#ifndef TITAN_ABI3_ENTRY_H
#define TITAN_ABI3_ENTRY_H

#include "titan.h"
#ifndef TITAN_BUILD_ABI3
#error "ABI 3 entry services require the ABI 3 runtime"
#endif

/* The generated image supplies all names, catalog rows and module choices.
 * No entry service needs access to the compiler or its metadata. */
typedef void (*TitanEntryInstall)(lua_State *L);
TITAN_RUNTIME_FUNC ptrdiff_t titan_entry_begin(lua_State *L, int expected, int hidden);
TITAN_RUNTIME_FUNC int titan_entry_wrong_type(lua_State *L, int index, const char *expected,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_entry_nonintegral(lua_State *L, int index,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC int titan_entry_bad_carrier(lua_State *L);
TITAN_RUNTIME_FUNC void titan_entry_catalog(lua_State *L, const TitanLinkedModule *entries, size_t count);
TITAN_RUNTIME_FUNC void titan_entry_skip_bootstrap(lua_State *L);

#ifdef TITAN_TARGET_BROWSER
TITAN_RUNTIME_FUNC void titan_browser_inherit_catalog(lua_State *L);
TITAN_RUNTIME_FUNC int titan_entry_initialize(uint64_t id, const char *name, TitanEntryInstall install,
    int has_browser);
TITAN_RUNTIME_FUNC int titan_entry_initialize_thread(uint64_t id, TitanEntryInstall install, int has_browser);
TITAN_RUNTIME_FUNC int titan_entry_run(uint64_t id, int argc, const unsigned char *const *argv,
    const size_t *lengths);
TITAN_RUNTIME_FUNC int titan_entry_thread_run(uint64_t id, uint32_t ctrl);
TITAN_RUNTIME_FUNC int titan_entry_invoke_unavailable(uint64_t id);
TITAN_RUNTIME_FUNC int titan_entry_call_sync_unavailable(void *result);
TITAN_RUNTIME_FUNC int titan_entry_close(uint64_t id);
#else
TITAN_RUNTIME_FUNC int titan_entry_main(int argc, char **argv, const char *name, TitanEntryInstall install);
#endif
#endif
