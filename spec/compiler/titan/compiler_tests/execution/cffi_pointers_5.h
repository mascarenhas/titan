#include <lauxlib.h>
#include <lstate.h>
#include <lobject.h>
            typedef struct lua_State lua_State;
            typedef struct TValue TValue;
            typedef struct ffi_unrelated_value {
                unsigned char ignored;
            } ffi_unrelated_value;

#if !defined(lobject_h) || !defined(lstate_h)
            static void ffi_reset_unsafe_outparam_finalized(void) {
            }
            static int ffi_was_unsafe_outparam_finalized(void) {
                return 0;
            }
            static void ffi_write_unsafe_gc_value(
                lua_State *state,
                ffi_unrelated_value *out
            ) {
                (void)state;
                (void)out;
            }
            static void ffi_collect_unsafe_outparam(lua_State *state) {
                (void)state;
            }
            static int ffi_unsafe_outparam_is_userdata(
                const TValue *value
            ) {
                (void)value;
                return 1;
            }
#else
            static int ffi_unsafe_outparam_finalized = 0;

            static int ffi_unsafe_outparam_gc(lua_State *state) {
                (void)state;
                ffi_unsafe_outparam_finalized = 1;
                return 0;
            }

            static void ffi_reset_unsafe_outparam_finalized(void) {
                ffi_unsafe_outparam_finalized = 0;
            }

            static int ffi_was_unsafe_outparam_finalized(void) {
                return ffi_unsafe_outparam_finalized;
            }

            static void ffi_write_unsafe_gc_value(
                lua_State *state,
                ffi_unrelated_value *out
            ) {
                lua_newuserdatauv(state, 0, 0);
                if (luaL_newmetatable(
                        state, "titan_ffi_unsafe_outparam_anchor")) {
                    lua_pushcfunction(state, ffi_unsafe_outparam_gc);
                    lua_setfield(state, -2, "__gc");
                }
                lua_setmetatable(state, -2);
                setuvalue(state, (TValue *)out,
                    uvalue(s2v(state->top.p - 1)));
                lua_pop(state, 1);
            }

            static void ffi_collect_unsafe_outparam(lua_State *state) {
                lua_gc(state, LUA_GCCOLLECT, 0);
            }

            static int ffi_unsafe_outparam_is_userdata(
                const TValue *value
            ) {
                return ttisfulluserdata(value);
            }
#endif
