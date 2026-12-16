/* Inspect the raw trace produced by errorhandler while the outlined LLVM
** bodies and their callers are still live on the native or JSPI stack. */
#include "titan.h"

#define SYMBOL(name) "demo_\xe2\x84\xb3_" name "_titan"
extern void foo(lua_State *, int) __asm__(SYMBOL("foo"));
extern void bar(lua_State *, int) __asm__(SYMBOL("bar"));

/* Reachable normal returns publish exactly once. A raise never executes the
** skipped callback's epilogue, even when caught inside another outline. */
static int completions;
static const int returns[] = {1, 2, 1, 2, 1, 3, 1, 1, 1};
void trace_complete(void) { ++completions; }

void trace_raise(lua_State *L, int site) {
    lua_pushinteger(L, site);
    lua_error(L);
}

static int launch_titanentry_lua(lua_State *L) {
    int mode = (int)lua_tointeger(L, 1);
    if (mode == 8) bar(L, 0);
    else foo(L, mode);
    return 0;
}

#ifdef NAME_ONLY
#define FRAME(line, name) "?: in " name
#else
#define FRAME(line, name) "outline.titan:" #line ": in " name
#endif

static const char *const expected[] = {
    FRAME(44, "demo.foo"),
    FRAME(66, "demo.foo"),
    FRAME(13, "demo.foo") "\n" FRAME(47, "demo.foo"),
    FRAME(44, "demo.foo") "\n" FRAME(15, "demo.foo"),
    FRAME(88, "demo.helper") "\n" FRAME(49, "demo.foo"),
    FRAME(44, "demo.foo") "\n" FRAME(51, "demo.foo"),
#ifdef NAME_ONLY
    /* Unregistered, unmapped foreign frames aren't Titan frames. */
    FRAME(53, "demo.foo"),
    FRAME(55, "demo.foo"),
#else
    FRAME(99, "raw_titan__protected_1") "\n" FRAME(53, "demo.foo"),
    FRAME(101, SYMBOL("foo") "__protected_0") "\n" FRAME(55, "demo.foo"),
#endif
    FRAME(44, "demo.foo") "\n" FRAME(111, "demo.bar"),
};

static int run(void) {
    lua_State *L = luaL_newstate();
    if (!L) return 1;
    lua_newtable(L);
    lua_pushliteral(L, "demo.foo"); lua_setfield(L, -2, SYMBOL("foo"));
    lua_pushliteral(L, "demo.bar"); lua_setfield(L, -2, SYMBOL("bar"));
    lua_pushliteral(L, "demo.helper"); lua_setfield(L, -2, SYMBOL("helper"));
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_NAMES_KEY);
#ifdef TITAN_TARGET_BROWSER
    lua_newtable(L);
    lua_pushcfunction(L, launch_titanentry_lua);
    lua_pushboolean(L, 1);
    lua_rawset(L, -3);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_ENTRIES_KEY);
#endif
    lua_pushcfunction(L, errorhandler);
    size_t count = sizeof(expected) / sizeof(expected[0]);
    for (size_t mode = 0; mode < count; mode++) {
        lua_pushnil(L);
        lua_setfield(L, LUA_REGISTRYINDEX, TITAN_BACKTRACE_KEY);
        lua_pushcfunction(L, launch_titanentry_lua);
        lua_pushinteger(L, (lua_Integer)mode);
        completions = 0;
        int status = lua_pcall(L, 1, 0, 1);
        lua_getfield(L, LUA_REGISTRYINDEX, TITAN_BACKTRACE_KEY);
        const char *trace = lua_tostring(L, -1);
        if (status != LUA_OK || completions != returns[mode] || !trace || strcmp(trace, expected[mode]) != 0) {
            fprintf(stderr, "outlined trace %zu: status=%d, completions=%d, expected:\n%s\nreceived:\n%s\n",
                    mode, status, completions, expected[mode], trace ? trace : "<missing>");
            lua_close(L);
            return 1;
        }
        lua_pop(L, 1);
    }
    lua_close(L);
    printf("%zu/%zu logical protected traces, including nested and recursive calls\n", count, count);
    fflush(stdout);
    return 0;
}

#ifdef TITAN_TARGET_BROWSER
__attribute__((export_name("titan_browser_trace_identity")))
const char *identity(void) {
    return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
}
__attribute__((export_name("titan_browser_entry")))
int entry(uint64_t id) { return id == 1 ? run() : 1; }
#else
int main(void) { return run(); }
#endif
