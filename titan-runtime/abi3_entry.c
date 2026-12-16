/* Common stack and process plumbing for LLVM-produced ABI 3 images. */
#include "abi3_entry.h"
#include "lualib.h"
#ifdef TITAN_TARGET_BROWSER
#include "titan/browser.h"
#endif

ptrdiff_t titan_entry_begin(lua_State *L, int expected, int hidden) {
    ptrdiff_t previous = L->errfunc;
    titan_lua_entry_pad_args(L, expected, hidden);
    if (!expected && !hidden) lua_pushnil(L);
    if (previous) {
        TValue *slot = s2v(restorestack(L, previous));
        if (ttislcf(slot) && fvalue(slot) == errorhandler) return previous;
    }
    lua_pushcfunction(L, errorhandler);
    L->errfunc = savestack(L, L->top.p - 1);
    return previous;
}

int titan_entry_wrong_type(lua_State *L, int index, const char *expected,
                           const char *file, int line, int column) {
    const char *found = titan_found_type_name(L, s2v(L->ci->func.p + index));
    return luaL_error(L, "%s:%d:%d: type error, expected %s but found %s",
                      file, line, column, expected, found);
}

int titan_entry_nonintegral(lua_State *L, int index, const char *file, int line, int column) {
    return luaL_error(L, "%s:%d:%d: type error, number '%f' has no integer representation",
                      file, line, column, lua_tonumber(L, index));
}

int titan_entry_bad_carrier(lua_State *L) {
    return luaL_error(L, "mistagged Titan strict-call closure");
}

void titan_entry_catalog(lua_State *L, const TitanLinkedModule *entries, size_t count) {
    /* Keep the descriptor in a separate traced registry entry. Entries are
     * immutable image data; only the two bounding pointers belong to L. */
    static const char key;
    TitanLinkedModules *modules = lua_newuserdatauv(L, sizeof(*modules), 0);
    modules->begin = entries;
    modules->end = entries + count;
    lua_rawsetp(L, LUA_REGISTRYINDEX, &key);
    lua_pushliteral(L, TITAN_LINKED_MODULES_KEY);
    lua_pushlightuserdata(L, modules);
    lua_rawset(L, LUA_REGISTRYINDEX);
}

static int argument_writer(lua_State *L) {
    if (lua_type(L, 1) != LUA_TSTRING)
        return luaL_error(L, "type error, expected string for standalone arguments");
    lua_settop(L, 1);
    return 1;
}

typedef struct {
    const char *name;
    TitanEntryInstall install;
    int argc;
    const unsigned char *const *argv;
    const size_t *lengths;
} Entry;

static void initialize(lua_State *L, const Entry *entry) {
    luaL_openlibs(L);
#ifdef TITAN_TARGET_BROWSER
    titan_browser_install_tmp_io(L);
    if (luaL_loadstring(L, TITAN_LUA_BROWSER_PROFILE) != LUA_OK) lua_error(L);
    lua_call(L, 0, 0);
#endif
    titan_install_searcher(L);
    entry->install(L);
    lua_getglobal(L, "require");
    lua_pushstring(L, entry->name);
    lua_call(L, 1, 0);
}

static int invoke(lua_State *L, const Entry *entry) {
    static const char argument_key;
    lua_getfield(L, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);
    lua_getfield(L, -1, entry->name);
    lua_getfield(L, -1, "main");
    lua_replace(L, 1);
    lua_settop(L, 1);
    /* Publish the proxy before creating any argument string. The writer and
     * the construction slot stay rooted even if allocation collects. */
    Table *metatable = titan_array_metatable(L);
    lua_pushconstlightuserdata(L, &argument_key);
    lua_pushcclosure(L, argument_writer, 1);
    TValue writer = lua_totvalue(L, -1);
    lua_pushnil(L);
    Table *arguments = titan_array_new(L, metatable, (lua_Unsigned)entry->argc, &writer, L->top.p - 1);
    lua_remove(L, -2);
    setuvalue(L, s2v(L->top.p - 1), titan_array_require_proxy(arguments));
    for (int i = 0; i < entry->argc; i++) {
        const char *arg = (const char *)entry->argv[i];
        if (entry->lengths) lua_pushlstring(L, entry->lengths[i] ? arg : "", entry->lengths[i]);
        else lua_pushstring(L, arg);
        titan_array_set_stack(L, arguments, (lua_Integer)i + 1, -1);
        lua_pop(L, 1);
    }
    titan_array_set_length(arguments, (lua_Unsigned)entry->argc);
    lua_getfield(L, LUA_REGISTRYINDEX, TITAN_MAIN_BOOTSTRAP_KEY);
    if (lua_isnil(L, -1)) {
        lua_pop(L, 1);
        lua_call(L, 1, 1);
    } else {
        lua_insert(L, 1);
        lua_call(L, 2, 1);
    }
    return 1;
}

TValue titan_entry_error_message(lua_State *L, int index) {
    index = lua_absindex(L, index);
    if (lua_tolstring(L, index, NULL)) return lua_totvalue(L, index);
    if (!luaL_callmeta(L, index, "__tostring") || lua_type(L, -1) != LUA_TSTRING)
        lua_pushfstring(L, "(error object is a %s value)", luaL_typename(L, index));
    return lua_totvalue(L, -1);
}

static int format_error(lua_State *L) {
    static const char prefix[] = "[string \"local arg = ...;...\"]:3: ";
    TValue value = titan_entry_error_message(L, 1);
    size_t length = tsslen(tsvalue(&value));
    const char *text = getstr(tsvalue(&value));
    while (length >= sizeof(prefix) - 1 && !memcmp(text, prefix, sizeof(prefix) - 1)) {
        text += sizeof(prefix) - 1;
        length -= sizeof(prefix) - 1;
    }
    lua_pushlstring(L, text, length);
    return 1;
}

typedef struct {
    const char *message, *trace;
    size_t message_length, trace_length;
} Failure;

static Failure report(lua_State *L, const char *name) {
    const int error_index = lua_gettop(L);
    Failure failure = {0};
    lua_getfield(L, LUA_REGISTRYINDEX, TITAN_BACKTRACE_KEY);
    lua_pushcfunction(L, format_error);
    lua_pushvalue(L, error_index);
    if (lua_pcall(L, 1, 1, 0) == LUA_OK)
        failure.message = lua_tolstring(L, -1, &failure.message_length);
    if (!failure.message) {
        failure.message = "error while reporting failure";
        failure.message_length = strlen(failure.message);
    }
    titan_unwind_clear_trace(L);
    lua_pushvalue(L, error_index + 1);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_BACKTRACE_KEY);
    if (lua_type(L, error_index + 1) == LUA_TSTRING)
        failure.trace = lua_tolstring(L, error_index + 1, &failure.trace_length);
    const char *base = strrchr(name, '.');
    fprintf(stderr, "%s: ", base ? base + 1 : name);
    fwrite(failure.message, 1, failure.message_length, stderr);
    fputc('\n', stderr);
    if (failure.trace) {
        const char *cursor = failure.trace, *end = cursor + failure.trace_length;
        fputs("stack traceback:", stderr);
        while (cursor < end) {
            const char *next = memchr(cursor, '\n', (size_t)(end - cursor));
            size_t size = (size_t)((next ? next : end) - cursor);
            fputs("\n\t", stderr);
            fwrite(cursor, 1, size, stderr);
            if (!next) break;
            cursor = next + 1;
        }
        fputc('\n', stderr);
    }
    return failure;
}

#ifndef TITAN_TARGET_BROWSER
static int pmain(lua_State *L) {
    Entry *entry = lua_touserdata(L, 1);
    lua_settop(L, 0);
    lua_pushinteger(L, entry->argc);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_MAIN_ARGC_KEY);
    lua_pushconstlightuserdata(L, entry->argv);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_MAIN_ARGV_KEY);
    initialize(L, entry);
    /* uv_setup_args may replace the original argv while requiring a module. */
    lua_getfield(L, LUA_REGISTRYINDEX, TITAN_MAIN_ARGV_KEY);
    entry->argv = lua_touserdata(L, -1);
    lua_pop(L, 1);
    if (entry->argc > 0) { entry->argc--; entry->argv++; }
    return invoke(L, entry);
}

int titan_entry_main(int argc, char **argv, const char *name, TitanEntryInstall install) {
    lua_State *L = luaL_newstate();
    if (!L) {
        fprintf(stderr, "%s: not enough memory for state\n", name);
        return EXIT_FAILURE;
    }
    Entry entry = {name, install, argc, (const unsigned char *const *)argv, NULL};
    lua_pushcfunction(L, errorhandler);
    lua_pushcfunction(L, pmain);
    lua_pushlightuserdata(L, &entry);
    int result = EXIT_FAILURE;
    if (lua_pcall(L, 1, 1, 1) == LUA_OK) result = (int)lua_tointeger(L, -1);
    else report(L, name);
    lua_close(L);
    return result;
}
#else
/* The reactor owns its state across run() operations. Only an admitted JSPI
 * entry may touch it. Completion synchronously copies the borrowed bytes. */
static lua_State *owner;
static uint32_t owner_token;
static const char *entry_name;

lua_State *titan_browser_owner_thread(void) { return owner; }

static int complete(titan_browser_completion *result) {
    fflush(stdout);
    fflush(stderr);
    titan_browser_complete(result);
    return 0;
}

int titan_browser_invalid_entry(uint64_t id, uint32_t operation, const char *message) {
    titan_browser_completion result = {.operation_id = id, .operation = operation,
        .status = TITAN_BROWSER_STATE, .application_status = 1,
        .message = (const unsigned char *)message, .message_length = (uint32_t)strlen(message)};
    return complete(&result);
}

static int initialize_owner(lua_State *L) {
    const Entry *entry = lua_touserdata(L, 1);
    lua_settop(L, 0);
    owner_token = titan_browser_host_state_open(NULL);
    if (!owner_token) return luaL_error(L, "browser state identity exhausted");
    initialize(L, entry);
    entry_name = entry->name;
    return 0;
}

static int run_owner(lua_State *L) {
    const Entry *entry = lua_touserdata(L, 1);
    lua_settop(L, 0);
    return invoke(L, entry);
}

static int drive(uint64_t id, uint32_t operation, Entry *entry, lua_CFunction worker) {
    lua_State *L = owner;
    titan_browser_completion result = {.operation_id = id, .operation = operation};
    const int top = lua_gettop(L);
    lua_pushcfunction(L, errorhandler);
    lua_pushcfunction(L, worker);
    lua_pushlightuserdata(L, entry);
    int results = operation == TITAN_BROWSER_MAIN;
    if (lua_pcall(L, 1, results, top + 1) != LUA_OK) {
        Failure failure = report(L, entry->name);
        result.status = TITAN_BROWSER_TITAN_ERROR;
        result.application_status = 1;
        result.message = (const unsigned char *)failure.message;
        result.message_length = (uint32_t)failure.message_length;
        result.trace = (const unsigned char *)failure.trace;
        result.trace_length = (uint32_t)failure.trace_length;
    } else if (results) {
        uint32_t low = (uint32_t)(lua_Unsigned)lua_tointeger(L, -1);
        result.application_status = low <= INT32_MAX ? (int32_t)low : -1 - (int32_t)(UINT32_MAX - low);
    }
    complete(&result);
    lua_settop(L, top);
    return 0;
}

int titan_entry_initialize(uint64_t id, const char *name, TitanEntryInstall install) {
    if (!titan_browser_entry_allowed(id, TITAN_BROWSER_INITIALIZE)) return -1;
    if (owner) return titan_browser_invalid_entry(id, TITAN_BROWSER_INITIALIZE, "browser state already initialized");
    owner = luaL_newstate();
    if (!owner) {
        static const unsigned char message[] = "not enough memory for state";
        titan_browser_completion result = {.operation_id = id, .operation = TITAN_BROWSER_INITIALIZE,
            .status = TITAN_BROWSER_MEMORY, .application_status = 1,
            .message = message, .message_length = sizeof(message) - 1};
        return complete(&result);
    }
    Entry entry = {.name = name, .install = install};
    return drive(id, TITAN_BROWSER_INITIALIZE, &entry, initialize_owner);
}

int titan_entry_run(uint64_t id, int argc, const unsigned char *const *argv, const size_t *lengths) {
    if (!titan_browser_entry_allowed(id, TITAN_BROWSER_MAIN)) return -1;
    if (!entry_name) return titan_browser_invalid_entry(id, TITAN_BROWSER_MAIN, "browser main is unavailable");
    Entry entry = {entry_name, NULL, argc, argv, lengths};
    return drive(id, TITAN_BROWSER_MAIN, &entry, run_owner);
}

int titan_entry_close(uint64_t id) {
    if (!titan_browser_entry_allowed(id, TITAN_BROWSER_CLOSE)) return -1;
    if (owner) {
        lua_State *L = owner;
        const uint32_t token = owner_token;
        owner = NULL;
        owner_token = 0;
        entry_name = NULL;
        if (token) titan_browser_host_state_closing(token);
        lua_close(L);
        if (token) titan_browser_host_state_closed(token);
    }
    titan_browser_completion result = {.operation_id = id, .operation = TITAN_BROWSER_CLOSE};
    return complete(&result);
}
#endif
