/* The provider object is linked here and also loaded as a DSO. Matching
 * names, layouts and declaration keys must not grant source-level authority. */
#include "titan.h"
#include "lauxlib.h"
#include "lualib.h"
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>

extern int luaopen_collaborator(lua_State *L);
extern const TitanRuntimeModule *dep_runtime(void);
extern void *dep_symbols(const char *name);

typedef const TitanRuntimeModule *(*View)(void);

static int check(void *provider) {
    View other = titan_cast_func(View, dlsym(provider, "dep_runtime"));
    TitanModuleSymbols symbols = titan_cast_func(TitanModuleSymbols, dlsym(provider, "dep_symbols"));
    if (!other || !symbols || other() == dep_runtime() || symbols == dep_symbols) return 1;
    if (dlsym(provider, "dep_source_owner") != NULL) return 2;
    if (strcmp(other()->name, "dep") || !titan_runtime_key_equal(&other()->abi_key, &dep_runtime()->abi_key)) return 3;
    for (size_t i = 0; i < other()->member_count; ++i) {
        const char *name = other()->members[i].name;
        if (strcmp(name, "secret") == 0 || strcmp(name, "hidden_count") == 0 ||
            strcmp(name, "LocalBox") == 0 || strcmp(name, "Open.hidden") == 0) return 4;
    }
    lua_State *L = luaL_newstate();
    if (!L) return 5;
    luaL_openlibs(L);
    /* Pre-elect a compatible but different physical owner before init. */
    other()->init(L);
    lua_pushcfunction(L, luaopen_collaborator);
    lua_pushliteral(L, "collaborator");
    int status = lua_pcall(L, 1, 1, 0);
    const char *why = status == LUA_OK ? NULL : lua_tostring(L, -1);
    int ok = why && strstr(why, "source import 'dep' found canonical module state from a different physical provider");
    if (!ok) fprintf(stderr, "unexpected source election: %s\n", why ? why : "accepted");
    lua_close(L);
    return ok ? 0 : 6;
}

int main(int argc, char **argv) {
    if (argc != 2) return 7;
    void *provider = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!provider) { fprintf(stderr, "%s\n", dlerror()); return 8; }
    int result = check(provider);
    dlclose(provider);
    return result;
}
