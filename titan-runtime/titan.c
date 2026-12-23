/* rand_s seeds the state scope domain id (see titan_entropy64). The CRT
** declares it only when this is defined before <stdlib.h>. */
#if defined(_WIN32) && !defined(_CRT_RAND_S)
#define _CRT_RAND_S
#endif
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
/* Keep Darwin's dlfcn extensions (including RTLD_DEFAULT) visible alongside
** the POSIX clock declarations, as in the other runtime translation units. */
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif

#include <stdlib.h>
#include <stdint.h>
#include <limits.h>
#include <string.h>
#include <math.h>
#if !defined(_WIN32)
#include <time.h>
#endif
#if !defined(_WIN32) && !defined(TITAN_TARGET_BROWSER)
#include <dlfcn.h>
#if defined(__linux__)
#include <link.h>
#elif defined(__APPLE__)
#include <mach-o/dyld.h>
#endif
#endif
#include "lua.h"
#include "lauxlib.h"
#include "lapi.h"
#include "ldo.h"
#include "lfunc.h"
#include "lgc.h"
#include "lobject.h"
#include "llimits.h"
#include "lstate.h"
#include "ltable.h"
#include "titan.h"
#if defined(_WIN32)
#include "titan_winloader.h"
#endif

/* Shared monotonic clock in nanoseconds. Keep platform declarations out of
** generated C so titan.timer and dependency-free titan.test share one
** implementation on native and browser targets. */
lua_Integer titan_monotonic_ns(void) {
#if defined(_WIN32)
    LARGE_INTEGER counter, frequency;
    lua_Integer seconds, nanoseconds;
    if (!QueryPerformanceFrequency(&frequency) || frequency.QuadPart <= 0 ||
        !QueryPerformanceCounter(&counter) || counter.QuadPart < 0)
        return -1;
    seconds = counter.QuadPart / frequency.QuadPart;
    /* Scale only the subsecond remainder, never the complete QPC counter. */
    nanoseconds = (lua_Integer)((long double)(counter.QuadPart %
        frequency.QuadPart) * 1000000000.0L / (long double)frequency.QuadPart);
    if (seconds > (LUA_MAXINTEGER - nanoseconds) / 1000000000)
        return -1;
    return seconds * 1000000000 + nanoseconds;
#else
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0 || now.tv_sec < 0 ||
        now.tv_sec > (LUA_MAXINTEGER - now.tv_nsec) / 1000000000)
        return -1;
    return (lua_Integer)now.tv_sec * 1000000000 + now.tv_nsec;
#endif
}

lua_Integer titan_test_monotonic_ns(void) {
    return titan_monotonic_ns();
}

#if defined(TITAN_TARGET_BROWSER)
#include <fcntl.h>
#include <unistd.h>

/*
** io.tmpfile and os.tmpname for browser Lua states. wasi-libc has no mkstemp
** or tmpfile, so the stock library's versions always fail. These create
** '/tmp/lua_XXXXXXXXXXXX' with O_EXCL: always under /tmp, never TMPDIR, so a
** durable mount never receives them. Random bytes would cost an entropy
** import, so each candidate name scrambles a per-image counter (SplitMix64)
** with the clock, when there is one. Only a name collision retries.
*/
#define TITAN_TMPNAME_SIZE 32
#define TITAN_TMPNAME_TRIES 64

/* Create a new file, write its name into 'name' and return its descriptor,
** or -1 with errno set (EEXIST after TITAN_TMPNAME_TRIES collisions). */
static int titan_browser_tmpfd(char name[TITAN_TMPNAME_SIZE]) {
    static uint64_t seq = 0;
    uint64_t clk = 0;
    struct timespec now;
    int tries;
    if (clock_gettime(CLOCK_REALTIME, &now) == 0)
        clk = ((uint64_t)now.tv_sec << 32) ^ (uint64_t)now.tv_nsec;
    for (tries = 0; tries < TITAN_TMPNAME_TRIES; tries++) {
        uint64_t x = (++seq * 0x9e3779b97f4a7c15ULL) ^ clk;
        int fd;
        x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
        x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
        x ^= x >> 31;
        snprintf(name, TITAN_TMPNAME_SIZE, "/tmp/lua_%012llx",
                 (unsigned long long)(x >> 16));
        fd = open(name, O_RDWR | O_CREAT | O_EXCL, 0600);
        if (fd != -1 || errno != EEXIST) return fd;
    }
    errno = EEXIST;
    return -1;
}

/* The closef of an io.tmpfile stream, as liolib's io_fclose. */
static int titan_browser_fclose(lua_State *L) {
    luaL_Stream *p = (luaL_Stream *)luaL_checkudata(L, 1, LUA_FILEHANDLE);
    errno = 0;
    return luaL_fileresult(L, fclose(p->f) == 0, NULL);
}

/* The handle exists before the file, so a memory error cannot leak the
** descriptor, and the file loses its name before Lua sees it. */
static int titan_browser_io_tmpfile(lua_State *L) {
    char name[TITAN_TMPNAME_SIZE];
    luaL_Stream *p = (luaL_Stream *)lua_newuserdatauv(L, sizeof(luaL_Stream), 0);
    int fd;
    p->f = NULL;  /* an incomplete stream, as liolib's newfile makes */
    p->closef = &titan_browser_fclose;
    luaL_setmetatable(L, LUA_FILEHANDLE);
    fd = titan_browser_tmpfd(name);
    if (fd != -1 && (unlink(name) != 0 || (p->f = fdopen(fd, "w+")) == NULL)) {
        int en = errno;  /* 'close' may change it */
        (void)close(fd);
        errno = en;
    }
    return p->f == NULL ? luaL_fileresult(L, 0, NULL) : 1;
}

static int titan_browser_os_tmpname(lua_State *L) {
    char name[TITAN_TMPNAME_SIZE];
    int fd = titan_browser_tmpfd(name);
    if (fd != -1 && close(fd) != 0) {
        (void)unlink(name);  /* best effort: never report a name that failed */
        fd = -1;
    }
    if (fd == -1)
        return luaL_error(L, "unable to generate a unique filename");
    lua_pushstring(L, name);
    return 1;
}

void titan_browser_install_tmp_io(lua_State *L) {
    int top = lua_gettop(L);
    luaL_checkstack(L, 3, "installing browser temporary files");
    lua_getfield(L, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);
    if (lua_getfield(L, -1, "io") == LUA_TTABLE) {
        lua_pushcfunction(L, titan_browser_io_tmpfile);
        lua_setfield(L, -2, "tmpfile");
    }
    lua_pop(L, 1);
    if (lua_getfield(L, -1, "os") == LUA_TTABLE) {
        lua_pushcfunction(L, titan_browser_os_tmpname);
        lua_setfield(L, -2, "tmpname");
    }
    lua_settop(L, top);
}
#endif

/*
** These assertions make the assumptions inherited from Lua's MAXASIZE
** definition explicit. They intentionally use C99-compatible negative-array
** diagnostics because Titan compiles generated/runtime C in C99 mode.
*/
typedef char titan_array_assert_matching_int_width[
    (l_numbits(unsigned int) == l_numbits(int)) ? 1 : -1];
typedef char titan_array_assert_capacity_fits_lua_integer[
    ((lua_Unsigned)TITAN_ARRAY_MAX_CAPACITY <=
     (lua_Unsigned)LUA_MAXINTEGER) ? 1 : -1];
typedef char titan_array_assert_useful_capacity[
    (TITAN_ARRAY_MAX_CAPACITY >= 2u) ? 1 : -1];

/*
** Compiled code opens Array elements in line (llvm/arrays.titan). It takes
** offsets and sizes from target.tpk, but it mirrors these ltable.h macros and
** the widths of the length and capacity. A macro over a runtime pointer is
** not a constant expression, so compare the text of its expansion.
*/
#define TITAN_ARRAY_TEXT(...) #__VA_ARGS__
#define TITAN_ARRAY_EXPANSION(...) TITAN_ARRAY_TEXT(__VA_ARGS__)
typedef char titan_array_assert_tag_address[
    (__builtin_strcmp(TITAN_ARRAY_EXPANSION(getArrTag(t,k)),
     "(((lu_byte*)((t)->array)) + sizeof(unsigned) + (k))") == 0) ? 1 : -1];
typedef char titan_array_assert_value_address[
    (__builtin_strcmp(TITAN_ARRAY_EXPANSION(getArrVal(t,k)),
     "((t)->array - 1 - (k))") == 0) ? 1 : -1];
typedef char titan_array_assert_length_address[
    (__builtin_strcmp(TITAN_ARRAY_EXPANSION(lenhint(t)),
     "((unsigned*)((t)->array))") == 0) ? 1 : -1];
typedef char titan_array_assert_length_width[
    (sizeof(unsigned int) == 4 && sizeof(((Table *)0)->asize) == 4) ? 1 : -1];
#undef TITAN_ARRAY_EXPANSION
#undef TITAN_ARRAY_TEXT

/* A write in line also decides whether luaC_barrierback would act. */
typedef char titan_array_assert_mark_bits[
    (bitmask(BLACKBIT) == 0x20 && WHITEBITS == 0x18 &&
     sizeof(((GCObject *)0)->marked) == 1) ? 1 : -1];
typedef char titan_array_assert_mark_offset[
    (offsetof(Table, marked) == offsetof(GCObject, marked) &&
     offsetof(TString, marked) == offsetof(GCObject, marked) &&
     offsetof(Udata, marked) == offsetof(GCObject, marked)) ? 1 : -1];

const char *titan_publish_function_type_tag(lua_State *L,
                                            const char *registry_key,
                                            const char *candidate) {
    if (!lua_checkstack(L, 1))
        luaL_error(L, "stack overflow publishing Titan function-type tag");

    /*
    ** The type-specific string slot elects one canonical tag independently of
    ** module/provider load order. A later publisher recovers that pointer
    ** rather than publishing its own translation-unit-local candidate.
    */
    lua_getfield(L, LUA_REGISTRYINDEX, registry_key);
    if (lua_isnil(L, -1)) {
        lua_pop(L, 1);
        lua_pushlightuserdata(L, (void *)candidate);
        lua_setfield(L, LUA_REGISTRYINDEX, registry_key);
        return candidate;
    }
    else {
        const char *canonical = (const char *)lua_touserdata(L, -1);
        lua_pop(L, 1);
        return canonical;
    }
}

static Table *titan_array_callback_metatable(lua_State *L, int index) {
    TValue value = lua_totvalue(L, lua_upvalueindex(index));
    if (!ttistable(&value))
        luaL_error(L, "invalid Titan array metatable");
    return hvalue(&value);
}

unsigned titan_array_growth(lua_State *L, lua_Unsigned index) {
    int clz = __builtin_clzll(index);
    unsigned capacity = (clz >= 33) ? (1u << (64 - clz)) : (TITAN_ARRAY_MAX_CAPACITY + 1u);
    if (TITAN_UNLIKELY(capacity > TITAN_ARRAY_MAX_CAPACITY))
        luaL_error(L, "array index too large");
    return capacity;
}

/* Implementation notes: doc/implementation/dense-arrays.md#authoritative-lenhint-and-resizing */
void titan_array_resize(lua_State *L, Table *backing,
                        lua_Unsigned capacity) {
    lua_Unsigned length;

    lua_assert(capacity <= TITAN_ARRAY_MAX_CAPACITY);
    lua_assert(capacity >= backing->asize);
    if (capacity == backing->asize)
        return;
    length = titan_array_length(backing);
    luaH_resizearray(L, backing, cast_uint(capacity));
    titan_array_set_length(backing, length);
}

lu_byte titan_array_get(Table *backing, lua_Integer index, TValue *result) {
    lua_Unsigned logical_index;
    lu_byte tag;

    if (index < 1) {
        setnilvalue(result);
        return LUA_VNIL;
    }
    logical_index = l_castS2U(index);
    if (logical_index >= backing->asize) {
        setnilvalue(result);
        return LUA_VNIL;
    }
    tag = *getArrTag(backing, cast_uint(logical_index));
    if (tagisempty(tag)) {
        setnilvalue(result);
        return LUA_VNIL;
    }
    farr2val(backing, cast_uint(logical_index), tag, result);
    return tag;
}

void titan_array_set_stack(lua_State *L, Table *backing, lua_Integer index,
                           int value_index) {
    TValue value;
    lua_Unsigned logical_index;
    lua_Unsigned length;

    if (index < 1)
        luaL_error(L, "Titan array index must be positive");
    logical_index = l_castS2U(index);
    value = lua_totvalue(L, value_index);
    length = titan_array_length(backing);

    if (logical_index >= backing->asize) {
        if (ttisnil(&value))
            return;
        titan_array_resize(L, backing, titan_array_growth(L, logical_index));
        value = lua_totvalue(L, value_index);
    }

    obj2arr(backing, cast_uint(logical_index), &value);
    luaC_barrierback(L, obj2gco(backing), &value);

    if (ttisnil(&value)) {
        if (logical_index == length) {
            do {
                length--;
            } while (length > 0 &&
                     tagisempty(*getArrTag(backing, cast_uint(length))));
            titan_array_set_length(backing, length);
        }
    }
    else if (logical_index > length) {
        titan_array_set_length(backing, logical_index);
    }
}

#ifdef TITAN_BUILD_ABI3
static Table *titan_array_receiver(lua_State *L, const TValue *receiver, Table *mt) {
    Table *backing = titan_array_try_backing(receiver, mt);
    if (!backing) luaL_error(L, "invalid Titan Array receiver");
    return backing;
}
#else
#define titan_array_receiver(L, receiver, mt) titan_array_require_backing(receiver)
#endif

static int titan_array_lua_index(lua_State *L) {
    Table *metatable = titan_array_callback_metatable(L, 1);
    Table *other_metatable = titan_array_callback_metatable(L, 2);
    TValue receiver = lua_totvalue(L, 1);
    Table *backing = titan_array_receiver(L, &receiver, metatable);
    lua_Integer index;
    TValue result = {0};

    if (lua_type(L, 2) != LUA_TNUMBER)
        return luaL_error(L, "Titan array index must be an integer");
    {
        int isinteger;
        index = lua_tointegerx(L, 2, &isinteger);
        if (!isinteger)
            return luaL_error(L, "Titan array index must be an integer");
    }
    titan_array_get(backing, index, &result);
    if (ttistable(&result)) {
        Udata *proxy = titan_array_try_proxy_either(
            hvalue(&result), metatable, other_metatable);
        if (proxy != NULL)
            setuvalue(L, &result, proxy);
    }
    lua_pushtvalue(L, result);
    return 1;
}

/* Implementation notes: doc/implementation/dense-arrays.md#array-writes */
static int titan_array_lua_newindex(lua_State *L) {
    TValue receiver = lua_totvalue(L, 1);
    Table *backing = titan_array_receiver(L, &receiver, titan_array_callback_metatable(L, 1));
    Udata *proxy = uvalue(&receiver);
    lua_Integer index;
    lua_Unsigned logical_index;
    int isinteger;

    if (lua_type(L, 2) != LUA_TNUMBER)
        return luaL_error(L, "Titan array index must be an integer");
    index = lua_tointegerx(L, 2, &isinteger);
    if (!isinteger)
        return luaL_error(L, "Titan array index must be an integer");
    if (index < 1)
        return luaL_error(L, "Titan array index must be positive");

    if (lua_isnil(L, 3)) {
        titan_array_set_stack(L, backing, index, 3);
        return 0;
    }

    logical_index = l_castS2U(index);
    if (logical_index >= backing->asize)
        cast_void(titan_array_growth(L, logical_index));

    if (!lua_checkstack(L, 2))
        return luaL_error(L, "stack overflow writing Titan array");
#ifdef TITAN_BUILD_ABI3
    if (!ttisCclosure(&proxy->uv[1].uv))
        return luaL_error(L, "invalid Titan Array writer");
#endif
    lua_pushtvalue(L, proxy->uv[1].uv);
    lua_pushvalue(L, 3);
    lua_call(L, 1, 1);

    titan_array_set_stack(L, backing, index, -1);
    lua_pop(L, 1);
    return 0;
}

static int titan_array_lua_len(lua_State *L) {
    TValue receiver = lua_totvalue(L, 1);
    Table *backing = titan_array_receiver(L, &receiver, titan_array_callback_metatable(L, 1));
    lua_pushinteger(L, cast_Integer(titan_array_length(backing)));
    return 1;
}

#define TITAN_ARRAY_METATABLE_PAIR "Titan array metatable pair"

static void titan_array_set_callback(lua_State *L, int metatable_index,
                                     const char *name,
                                     lua_CFunction callback,
                                     int self_index, int other_index) {
    metatable_index = lua_absindex(L, metatable_index);
    self_index = lua_absindex(L, self_index);
    other_index = lua_absindex(L, other_index);
    lua_pushstring(L, name);
    lua_pushvalue(L, self_index);
    lua_pushvalue(L, other_index);
    lua_pushcclosure(L, callback, 2);
    lua_rawset(L, metatable_index);
}

static void titan_array_initialize_metatable(lua_State *L,
                                             int metatable_index,
                                             const char *name,
                                             int self_index,
                                             int other_index,
                                             int mutable) {
    metatable_index = lua_absindex(L, metatable_index);
    lua_pushinteger(L, mutable ? TITAN_ARRAY : TITAN_CONST_ARRAY);
    lua_rawsetp(L, metatable_index, TITAN_BRAND);
    lua_pushstring(L, name);
    lua_setfield(L, metatable_index, "__name");
    lua_pushstring(L, name);
    lua_setfield(L, metatable_index, "__metatable");
    titan_array_set_callback(L, metatable_index, "__index",
                             titan_array_lua_index,
                             self_index, other_index);
    if (mutable)
        titan_array_set_callback(L, metatable_index, "__newindex",
                                 titan_array_lua_newindex,
                                 self_index, other_index);
    titan_array_set_callback(L, metatable_index, "__len",
                             titan_array_lua_len,
                             self_index, other_index);
}

static void titan_array_publish_registry_entry(lua_State *L,
                                               const char *name,
                                               Table *metatable) {
    TValue value;

    lua_getfield(L, LUA_REGISTRYINDEX, name);
    value = lua_totvalue(L, -1);
    if (ttisnil(&value)) {
        lua_pop(L, 1);
        sethvalue(L, &value, metatable);
        lua_pushtvalue(L, value);
        lua_setfield(L, LUA_REGISTRYINDEX, name);
    }
    else {
        if (!ttistable(&value) || hvalue(&value) != metatable)
            luaL_error(L, "invalid Titan array metatable registry entry");
        lua_pop(L, 1);
    }
}

/* Implementation notes: doc/implementation/const-values.md#runtime-array-pair */
void titan_array_metatables(lua_State *L, Table **mutable_out,
                            Table **const_out) {
    int base;
    Table *mutable_metatable;
    Table *const_metatable;
    TValue value;

    if (mutable_out == NULL || const_out == NULL)
        luaL_error(L, "invalid Titan array metatable output");
    if (!lua_checkstack(L, 8))
        luaL_error(L, "stack overflow creating Titan array metatables");
    base = lua_gettop(L);

    lua_getfield(L, LUA_REGISTRYINDEX, TITAN_ARRAY_METATABLE_PAIR);
    value = lua_totvalue(L, -1);
    if (ttisnil(&value)) {
        int mutable_index;
        int const_index;
        int pair_index;

        lua_pop(L, 1);
        lua_getfield(L, LUA_REGISTRYINDEX, TITAN_ARRAY_METATABLE);
        if (!lua_isnil(L, -1))
            luaL_error(L, "invalid Titan array metatable registry entry");
        lua_pop(L, 1);
        lua_getfield(L, LUA_REGISTRYINDEX, TITAN_CONST_ARRAY_METATABLE);
        if (!lua_isnil(L, -1))
            luaL_error(L, "invalid Titan array metatable registry entry");
        lua_pop(L, 1);

        lua_newtable(L);
        mutable_index = lua_gettop(L);
        lua_newtable(L);
        const_index = lua_gettop(L);
        titan_array_initialize_metatable(
            L, mutable_index, TITAN_ARRAY_METATABLE,
            mutable_index, const_index, 1);
        titan_array_initialize_metatable(
            L, const_index, TITAN_CONST_ARRAY_METATABLE,
            const_index, mutable_index, 0);

        value = lua_totvalue(L, mutable_index);
        lua_assert(ttistable(&value));
        mutable_metatable = hvalue(&value);
        value = lua_totvalue(L, const_index);
        lua_assert(ttistable(&value));
        const_metatable = hvalue(&value);
        lua_assert(mutable_metatable != const_metatable);

        /*
        ** The single pair table is the canonical publication point. Both
        ** callback families already close over the complete pair, so no
        ** callback can observe one identity while the other is incomplete.
        ** The traditional named entries are projections retained for normal
        ** luaL_getmetatable users and are repaired from the canonical pair if
        ** an allocation interrupted publication after this point.
        */
        lua_newtable(L);
        pair_index = lua_gettop(L);
        lua_pushvalue(L, mutable_index);
        lua_rawseti(L, pair_index, 1);
        lua_pushvalue(L, const_index);
        lua_rawseti(L, pair_index, 2);
        lua_pushvalue(L, pair_index);
        lua_setfield(L, LUA_REGISTRYINDEX, TITAN_ARRAY_METATABLE_PAIR);
        titan_array_publish_registry_entry(
            L, TITAN_ARRAY_METATABLE, mutable_metatable);
        titan_array_publish_registry_entry(
            L, TITAN_CONST_ARRAY_METATABLE, const_metatable);
    }
    else {
        int pair_index;

        if (!ttistable(&value))
            luaL_error(L, "invalid Titan array metatable pair registry entry");
        pair_index = lua_gettop(L);
        lua_rawgeti(L, pair_index, 1);
        value = lua_totvalue(L, -1);
        if (!ttistable(&value))
            luaL_error(L, "invalid Titan array metatable pair registry entry");
        mutable_metatable = hvalue(&value);
        lua_pop(L, 1);
        lua_rawgeti(L, pair_index, 2);
        value = lua_totvalue(L, -1);
        if (!ttistable(&value))
            luaL_error(L, "invalid Titan array metatable pair registry entry");
        const_metatable = hvalue(&value);
        lua_pop(L, 1);
        if (mutable_metatable == const_metatable)
            luaL_error(L, "invalid Titan array metatable pair registry entry");
        titan_array_publish_registry_entry(
            L, TITAN_ARRAY_METATABLE, mutable_metatable);
        titan_array_publish_registry_entry(
            L, TITAN_CONST_ARRAY_METATABLE, const_metatable);
    }

    lua_settop(L, base);
    *mutable_out = mutable_metatable;
    *const_out = const_metatable;
}

void titan_array_cached_metatables(lua_State *L, Table **mutable_out,
                                   Table **const_out) {
    TValue pair_value;
    TValue mutable_value;
    TValue const_value;
    TString *registry_key;
    Table *pair;
    lu_byte tag;

    lua_assert(mutable_out != NULL && const_out != NULL);
    lua_assert(ttistable(&G(L)->l_registry));
    registry_key = luaS_newliteral(L, TITAN_ARRAY_METATABLE_PAIR);
    tag = luaH_getstr(
        hvalue(&G(L)->l_registry), registry_key, &pair_value);
    lua_assert(!tagisempty(tag) && ttistable(&pair_value));
    pair = hvalue(&pair_value);
    tag = luaH_getint(pair, 1, &mutable_value);
    lua_assert(!tagisempty(tag) && ttistable(&mutable_value));
    tag = luaH_getint(pair, 2, &const_value);
    lua_assert(!tagisempty(tag) && ttistable(&const_value));
    lua_assert(hvalue(&mutable_value) != hvalue(&const_value));
    (void)tag;
    *mutable_out = hvalue(&mutable_value);
    *const_out = hvalue(&const_value);
}

Table *titan_array_metatable(lua_State *L) {
    Table *mutable_metatable;
    Table *const_metatable;
    titan_array_metatables(L, &mutable_metatable, &const_metatable);
    cast_void(const_metatable);
    return mutable_metatable;
}

/* Implementation notes: doc/implementation/dense-arrays.md#runtime-construction */
Table *titan_array_new_impl(lua_State *L, Table *metatable,
                            lua_Unsigned capacity,
                            const TValue *writer, int mutable,
                            StkId result) {
    Table *backing;
    Udata *proxy;
    TValue proxy_value;
    TValue writer_value = {0};

    lua_assert(metatable != NULL);
    lua_assert(result != NULL);
    if (mutable) {
        lua_assert(writer != NULL && writer != s2v(result));
        writer_value = *writer;
        lua_assert(ttisCclosure(&writer_value));
    }
    else {
        lua_assert(writer == NULL);
        setnilvalue(&writer_value);
    }
    lua_assert(capacity <= TITAN_ARRAY_MAX_CAPACITY);

    backing = luaH_new(L);
    sethvalue2s(L, result, backing);
    /* Physical array capacity is capacity + 1 (slot 0 for proxy), hash size is 0. */
    luaH_resize(L, backing, cast_uint(capacity + 1u), 0);
    titan_array_set_length(backing, 0);

    proxy = luaS_newudata(L, 0, 2);
    proxy->metatable = metatable;
    sethvalue(L, &proxy->uv[0].uv, backing);
    setobj(L, &proxy->uv[1].uv, &writer_value);
    luaC_objbarrier(L, proxy, metatable);
    luaC_checkfinalizer(L, obj2gco(proxy), metatable);
    luaC_barrierback(L, obj2gco(proxy), &proxy->uv[0].uv);
    if (mutable)
        luaC_barrierback(L, obj2gco(proxy), &proxy->uv[1].uv);

    setuvalue(L, &proxy_value, proxy);
    obj2arr(backing, 0, &proxy_value);
    luaC_barrierback(L, obj2gco(backing), &proxy_value);

    luaC_checkGC(L);
    lua_assert(titan_array_try_proxy(backing, metatable) == proxy);
    lua_assert(mutable ? ttisCclosure(&proxy->uv[1].uv)
                       : ttisnil(&proxy->uv[1].uv));
    return backing;
}

/* Implementation notes: doc/implementation/dense-arrays.md#mutable-to-const-lowering */
Table *titan_array_shallow_copy(lua_State *L, Table *source,
                                Table *mutable_metatable,
                                Table *const_metatable,
                                StkId result) {
    lua_Unsigned length;
    lua_Unsigned i;
    Table *target;
    TValue value;

    lua_assert(mutable_metatable != NULL && const_metatable != NULL);
    lua_assert(mutable_metatable != const_metatable);
    lua_assert(result != NULL);
    lua_assert(titan_array_try_proxy(source, mutable_metatable) != NULL);
    length = titan_array_length(source);
    /*
    ** Preserve the source's physical allocation as well as its logical
    ** length. Copying only the logical prefix below still leaves any spare
    ** capacity empty. Note source->asize includes slot 0 (capacity + 1).
    */
    target = titan_const_array_new(L, const_metatable,
                                   (lua_Unsigned)(source->asize - 1u), result);

    for (i = 1; i <= length; i++) {
        lu_byte tag = *getArrTag(source, cast_uint(i));
        if (!tagisempty(tag)) {
            farr2val(source, cast_uint(i), tag, &value);
            obj2arr(target, cast_uint(i), &value);
            luaC_barrierback(L, obj2gco(target), &value);
        }
    }
    titan_array_set_length(target, length);
    lua_assert(target->asize == source->asize);
    lua_assert(titan_array_try_proxy(target, const_metatable) != NULL);
    return target;
}

Table *titan_array_freeze(lua_State *L, Table *backing,
                          Table *mutable_metatable,
                          Table *const_metatable) {
    Udata *proxy;

    lua_assert(mutable_metatable != NULL && const_metatable != NULL);
    lua_assert(mutable_metatable != const_metatable);
    lua_assert(backing != NULL && backing->asize > 0);
    proxy = gco2u(getArrVal(backing, 0)->gc);
    lua_assert(proxy->metatable == mutable_metatable);
    lua_assert(ttisCclosure(&proxy->uv[1].uv));

    proxy->metatable = const_metatable;
    luaC_objbarrier(L, proxy, const_metatable);
    luaC_checkfinalizer(L, obj2gco(proxy), const_metatable);
    setnilvalue(&proxy->uv[1].uv);

    lua_assert(titan_array_try_proxy(backing, mutable_metatable) == NULL);
    lua_assert(titan_array_try_proxy(backing, const_metatable) == proxy);
    lua_assert(ttisnil(&proxy->uv[1].uv));
    return backing;
}

static void titan_bt_addframe_lstring(luaL_Buffer *buf, int *wrote_any,
                                      const char *text, size_t len) {
    if (*wrote_any) luaL_addchar(buf, '\n');
    luaL_addlstring(buf, text, len);
    *wrote_any = 1;
}

static void titan_bt_addframe(luaL_Buffer *buf, int *wrote_any,
                              const char *text) {
    titan_bt_addframe_lstring(buf, wrote_any, text, strlen(text));
}

/* Native-stack capture backend. libbacktrace symbolizes PCs across every
** loaded provider to a #line-attributed .titan file/line (and recovers inlined
** frames); the old execinfo path is kept as a no-DWARF fallback for platforms
** without libbacktrace (e.g. musl/Alpine). Define TITAN_NO_LIBBACKTRACE to
** force the fallback. */
#if defined(TITAN_TARGET_BROWSER)
#include "browser/titan-browser-trace.h"
#elif !defined(TITAN_NO_LIBBACKTRACE)
#include "backtrace.h"
#define TITAN_HAVE_LIBBACKTRACE 1
#elif !defined(_WIN32)
#include <execinfo.h>
#endif

#if !defined(TITAN_HAVE_LIBBACKTRACE) && !defined(TITAN_TARGET_BROWSER)
/* Convert a luaL_traceback-style string into Titan's raw traceback value:
** remove the leading "stack traceback:" line and strip the presentation tab
** from the beginning of each frame line. */
static void titan_add_raw_lua_trace(luaL_Buffer *buf, int *wrote_any,
                                    const char *trace) {
    const char *p = trace;
    if (p == NULL) return;
    if (strncmp(p, "stack traceback:", 16) == 0) {
        p += 16;
        if (*p == '\n') p++;
    }
    while (*p != '\0') {
        const char *e;
        size_t len;
        if (*p == '\t') p++;
        e = strchr(p, '\n');
        len = e ? (size_t)(e - p) : strlen(p);
        if (len > 0) {
            titan_bt_addframe_lstring(buf, wrote_any, p, len);
        }
        if (e == NULL) break;
        p = e + 1;
    }
}
#else
/* A best-effort function name for a CallInfo, mirroring luaL_traceback's
** pushfuncname but without the global-name search (which would manipulate the
** Lua stack while a luaL_Buffer is open at the top). Writes into `out` and
** returns it; never pushes to the stack. */
static const char *titan_funcname(lua_Debug *ar, char *out, size_t outsz) {
    if (ar->namewhat != NULL && ar->namewhat[0] != '\0' && ar->name != NULL) {
        snprintf(out, outsz, "%s '%s'", ar->namewhat, ar->name);
    } else if (ar->what != NULL && ar->what[0] == 'm') {
        snprintf(out, outsz, "main chunk");
    } else if (ar->what != NULL && ar->what[0] != 'C') {
        snprintf(out, outsz, "function <%s:%d>", ar->short_src,
                 ar->linedefined);
    } else {
        snprintf(out, outsz, "?");
    }
    return out;
}
#endif
#ifdef TITAN_HAVE_LIBBACKTRACE
/* libbacktrace snapshots the set of loaded objects ONCE, on the first
** symbolization, and never re-scans. Windows uses a PE module snapshot with
** loader notifications disabled; Unix caches the dl_iterate_phdr result. A
** module loaded after that snapshot would have no symbols, so provider loads
** (loadlib() and the Titan searcher in titan_path.c) and generated luaopen_*
** functions invalidate this cached state after successful
** loads; the next capture lazily re-creates it and re-snapshots. The state is
** never freed (a small, bounded leak), never recreated per-error. Keep a
** versioned refcounted holder at TITAN_BT_SHARED_KEY so every titan.o image in
** that state AND every independent state / thread worker spawned from it shares
** one snapshot bound to an OS-pinned image without relying on mutable per-DSO C
** globals or reinterpreting the legacy ABI-2 TITAN_BT_STATE_KEY slot. */
static void titan_bt_error(void *data, const char *msg, int errnum) {
    (void)data; (void)msg; (void)errnum;  /* swallow: a missing frame is fine */
}

static void titan_bt_warm_syminfo_cb(void *data, uintptr_t pc,
                                     const char *symname, uintptr_t symval,
                                     uintptr_t symsize) {
    (void)data; (void)pc; (void)symname; (void)symval; (void)symsize;
}

static void *titan_bt_create_and_warm(void) {
    struct backtrace_state *state =
        backtrace_create_state(NULL, 1, titan_bt_error, NULL);
    if (state == NULL) return NULL;
    /* Warm fileline_initialize synchronously under init_lock so concurrent
    ** worker threads never race in fileline_initialize and leak duplicate
    ** image symbol/DWARF tables. */
    backtrace_syminfo(state, 0, titan_bt_warm_syminfo_cb,
                      titan_bt_error, NULL);
    return (void *)state;
}

static uintptr_t titan_bt_image_base(const void *addr) {
    if (addr == NULL) return 0;
#if defined(_WIN32)
    {
        HMODULE mod = NULL;
        if (!GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                (LPCWSTR)addr, &mod) || mod == NULL) {
            return 0;
        }
        return (uintptr_t)mod;
    }
#else
    {
        Dl_info info;
        if (dladdr(addr, &info) == 0 || info.dli_fbase == NULL) return 0;
        return (uintptr_t)info.dli_fbase;
    }
#endif
}

#if defined(__linux__)
typedef struct {
    uintptr_t addr;
    int in_main;
} titan_bt_main_probe;

static int titan_bt_main_phdr_cb(struct dl_phdr_info *info, size_t size,
                                 void *data) {
    titan_bt_main_probe *probe = (titan_bt_main_probe *)data;
    ElfW(Half) i;
    (void)size;
    if (info->dlpi_name != NULL && info->dlpi_name[0] != '\0') return 1;
    for (i = 0; i < info->dlpi_phnum; i++) {
        if (info->dlpi_phdr[i].p_type == PT_LOAD) {
            uintptr_t lo = (uintptr_t)info->dlpi_addr +
                (uintptr_t)info->dlpi_phdr[i].p_vaddr;
            uintptr_t hi = lo + (uintptr_t)info->dlpi_phdr[i].p_memsz;
            if (probe->addr >= lo && probe->addr < hi) {
                probe->in_main = 1;
                return 1;
            }
        }
    }
    return 1;
}
#endif

static int titan_bt_is_main_executable(const void *addr) {
    if (addr == NULL) return 0;
#if defined(_WIN32)
    {
        HMODULE main_mod = GetModuleHandleW(NULL);
        uintptr_t base = titan_bt_image_base(addr);
        return main_mod != NULL && base == (uintptr_t)main_mod;
    }
#elif defined(__APPLE__)
    {
        uintptr_t main_base = (uintptr_t)_dyld_get_image_header(0);
        uintptr_t base = titan_bt_image_base(addr);
        return main_base != 0 && base == main_base;
    }
#elif defined(__linux__)
    {
        titan_bt_main_probe probe;
        probe.addr = (uintptr_t)addr;
        probe.in_main = 0;
        dl_iterate_phdr(titan_bt_main_phdr_cb, &probe);
        return probe.in_main;
    }
#else
    return 0;
#endif
}

/* Ensure the OS image containing `addr` stays mapped for the process lifetime.
** Returns 1 and writes `*base_out` iff the image is permanently pinned; fails
** closed (returns 0) when permanence cannot be established. */
static int titan_bt_pin_image(const void *addr, uintptr_t *base_out) {
    if (addr == NULL) return 0;
#if defined(_WIN32)
    {
        HMODULE mod = NULL;
        if (!GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                GET_MODULE_HANDLE_EX_FLAG_PIN,
                (LPCWSTR)addr, &mod) || mod == NULL) {
            return 0;
        }
        if (base_out != NULL) *base_out = (uintptr_t)mod;
        return 1;
    }
#else
    {
        Dl_info info;
        void *h;
        if (dladdr(addr, &info) == 0 || info.dli_fbase == NULL) return 0;
        if (base_out != NULL) *base_out = (uintptr_t)info.dli_fbase;
        if (titan_bt_is_main_executable(addr)) return 1;
        if (info.dli_fname == NULL || info.dli_fname[0] == '\0') return 0;
        h = dlopen(info.dli_fname, RTLD_LAZY | RTLD_NOLOAD | RTLD_NODELETE);
        if (h == NULL) return 0;
#if defined(__linux__)
        {
            struct link_map *lm = NULL;
            if (dlinfo(h, RTLD_DI_LINKMAP, &lm) != 0 || lm == NULL ||
                    (uintptr_t)lm->l_addr != (uintptr_t)info.dli_fbase) {
                dlclose(h);
                return 0;
            }
        }
#endif
        return 1;
    }
#endif
}

static uintptr_t titan_bt_handle_base(void *handle) {
    if (handle == NULL) return 0;
#if defined(_WIN32)
    return (uintptr_t)handle;
#elif defined(__linux__)
    {
        struct link_map *lm = NULL;
        if (dlinfo(handle, RTLD_DI_LINKMAP, &lm) == 0 && lm != NULL) {
            return (uintptr_t)lm->l_addr;
        }
        return 0;
    }
#else
    return 0;
#endif
}

/* Look up whether `addr`'s OS image is recorded in this Lua state's permanent
** provider handle table using a pre-pushed TITAN_LIBS_KEY string at
** `libs_key_idx`. Performs zero Lua allocations / GC checks (XP-6). */
static void *titan_bt_find_in_libs_by_key(lua_State *L, int libs_key_idx,
                                          const void *addr, uintptr_t base) {
    int top = lua_gettop(L);
    void *matched = NULL;
#if defined(__APPLE__)
    void *probe_handle = NULL;
#endif
    if (base == 0 || !lua_checkstack(L, 3)) return NULL;
    lua_pushvalue(L, libs_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (!lua_istable(L, -1)) {
        lua_settop(L, top);
        return NULL;
    }
#if defined(__APPLE__)
    {
        Dl_info info;
        if (addr != NULL && dladdr(addr, &info) != 0 &&
                info.dli_fname != NULL && info.dli_fname[0] != '\0') {
            probe_handle = dlopen(info.dli_fname, RTLD_LAZY | RTLD_NOLOAD);
        }
    }
#else
    (void)addr;
#endif
    lua_pushnil(L);
    while (lua_next(L, -2) != 0) {
        void *lib = lua_touserdata(L, -1);
        lua_pop(L, 1);
        if (lib == NULL) continue;
#if defined(__APPLE__)
        if (probe_handle != NULL && lib == probe_handle) {
            matched = lib;
            lua_pop(L, 1);
            break;
        }
#else
        if (titan_bt_handle_base(lib) == base) {
            matched = lib;
            lua_pop(L, 1);
            break;
        }
#endif
    }
#if defined(__APPLE__)
    if (probe_handle != NULL) dlclose(probe_handle);
#endif
    lua_settop(L, top);
    return matched;
}

/* Seed `shared->perm_images` from all permanent providers in `L`'s
** TITAN_LIBS_KEY using a pre-pushed key at `libs_key_idx`. Returns 1 if any
** entry was previously unrecorded on `shared`, 0 otherwise. Performs zero Lua
** allocations / GC checks and never holds perm_lock across Lua calls (XP-6/9). */
static int titan_bt_seed_perm_from_libs_by_key(lua_State *L, int libs_key_idx,
                                               titan_bt_shared *shared) {
    int top = lua_gettop(L);
    int added_new = 0;
    if (shared == NULL || !lua_checkstack(L, 3)) return 0;
    lua_pushvalue(L, libs_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (!lua_istable(L, -1)) {
        lua_settop(L, top);
        return 0;
    }
    lua_pushnil(L);
    while (lua_next(L, -2) != 0) {
        void *lib = lua_touserdata(L, -1);
        lua_pop(L, 1);
        if (lib != NULL) {
            uintptr_t base = titan_bt_handle_base(lib);
            titan_bt_spin_lock(&shared->perm_lock);
            if (!titan_bt_perm_add_locked(shared, lib, base)) {
                added_new = 1;
            }
            titan_bt_spin_unlock(&shared->perm_lock);
        }
    }
    lua_settop(L, top);
    return added_new;
}

static int titan_bt_cache_gc(lua_State *L) {
    if (lua_type(L, 1) == LUA_TUSERDATA &&
            lua_rawlen(L, 1) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, 1);
        titan_bt_shared *shared = cache->shared;
        cache->shared = NULL;
        titan_bt_shared_release(shared);
    }
    return 0;
}

static void titan_bt_lock(int *lock) {
    while (__atomic_exchange_n(lock, 1, __ATOMIC_ACQUIRE) != 0) {
#if defined(_WIN32)
        Sleep(1);
#else
        struct timespec ts;
        ts.tv_sec = 0;
        ts.tv_nsec = 1000000;
        nanosleep(&ts, NULL);
#endif
    }
}

static void titan_bt_unlock(int *lock) {
    __atomic_store_n(lock, 0, __ATOMIC_RELEASE);
}

static titan_bt_shared *titan_bt_alloc_shared(void *(*create_fn)(void),
                                              lua_CFunction cache_gc_fn,
                                              uintptr_t owner_base,
                                              int pinned) {
    titan_bt_shared *shared =
        (titan_bt_shared *)calloc(1, sizeof(titan_bt_shared));
    if (shared == NULL) return NULL;
    shared->create_state = create_fn;
    shared->cache_gc = cache_gc_fn;
    shared->owner_base = owner_base;
    shared->refs = 1;
    shared->pinned = pinned;
    return shared;
}

/* Install a new registry cache userdata at TITAN_BT_SHARED_KEY in `L` with a
** fresh 1-entry metatable bound to `shared->cache_gc` (XP-2: never reuses a
** prior image's registry metatable). All allocating Lua calls and the legacy
** TITAN_BT_STATE_KEY sentinel arming run BEFORE reading `old_cache` or
** acquiring/retaining `shared` (XP-1 / XP-4 / XP-6). */
static void titan_bt_detach_v2_by_key(lua_State *L, int shared_key_idx) {
    lua_pushvalue(L, shared_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) == LUA_TUSERDATA &&
            lua_rawlen(L, -1) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, -1);
        titan_bt_shared *shared = cache->shared;
        cache->shared = NULL;
        titan_bt_shared_release(shared);
    }
    lua_pop(L, 1);
    lua_pushvalue(L, shared_key_idx);
    lua_pushnil(L);
    lua_rawset(L, LUA_REGISTRYINDEX);
}

/* Read the current v2 holder using pre-pushed keys; if the legacy ABI-2 slot
** diverged from uv[1], sets `*stale_out = 1` and returns NULL (XP-1/6). */
static titan_bt_shared *titan_bt_current_valid_shared(lua_State *L,
                                                      int state_key_idx,
                                                      int shared_key_idx,
                                                      int *stale_out) {
    titan_bt_shared *shared = NULL;
    int cache_idx;
    if (stale_out != NULL) *stale_out = 0;
    lua_pushvalue(L, shared_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    cache_idx = lua_gettop(L);
    if (lua_type(L, cache_idx) == LUA_TUSERDATA &&
            lua_rawlen(L, cache_idx) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, cache_idx);
        if (cache->shared != NULL) {
            if (titan_bt_legacy_matches(L, cache_idx, state_key_idx)) {
                shared = cache->shared;
            } else if (stale_out != NULL) {
                *stale_out = 1;
            }
        }
    }
    lua_pop(L, 1);
    return shared;
}

static titan_bt_shared *titan_bt_install_cache(lua_State *L,
                                               titan_bt_shared *shared,
                                               int retain,
                                               int pinned) {
    int top = lua_gettop(L);
    int shared_key_idx, state_key_idx, gc_key_idx, cache_idx;
    lua_CFunction gc_fn = (shared != NULL) ? shared->cache_gc : titan_bt_cache_gc;
    titan_bt_cache *old_cache = NULL;
    titan_bt_cache *cache;
    if (gc_fn == NULL || titan_state_closing(L) || !lua_checkstack(L, 10)) {
        return NULL;
    }

    /* Pre-push string keys and complete every allocating Lua call BEFORE
    ** borrowing `old_cache` or acquiring native ownership of `shared`. */
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    shared_key_idx = top + 1;
    lua_pushliteral(L, TITAN_BT_STATE_KEY);
    state_key_idx = top + 2;
    lua_pushliteral(L, "__gc");
    gc_key_idx = top + 3;

    /* 1 uservalue slot roots the expected legacy token (preventing ABA). */
    cache = (titan_bt_cache *)lua_newuserdatauv(L, sizeof(titan_bt_cache), 1);
    cache_idx = top + 4;
    cache->shared = NULL;
    lua_createtable(L, 0, 1);
    lua_pushvalue(L, gc_key_idx);
    lua_pushcfunction(L, gc_fn);
    lua_rawset(L, -3);
    lua_setmetatable(L, cache_idx);

    /* Preserve an existing legacy userdata (zero thrash for valid old handlers)
    ** and root it in uv[1]; otherwise ensure TITAN_BT_STATE_KEY == true and
    ** store true in uv[1] (XP-1). */
    lua_pushvalue(L, state_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) == LUA_TUSERDATA) {
        lua_setiuservalue(L, cache_idx, 1);
    } else {
        int already_true =
            (lua_type(L, -1) == LUA_TBOOLEAN && lua_toboolean(L, -1) != 0);
        lua_pop(L, 1);
        if (!already_true) {
            lua_pushvalue(L, state_key_idx);
            lua_pushboolean(L, 1);
            lua_rawset(L, LUA_REGISTRYINDEX);
        }
        lua_pushboolean(L, 1);
        lua_setiuservalue(L, cache_idx, 1);
    }

    if (titan_state_closing(L)) {
        lua_settop(L, top);
        return NULL;
    }

    /* Fetch the CURRENT old_cache AFTER all GC-capable allocations finished,
    ** keeping it rooted at top + 5 while installing the replacement. */
    lua_pushvalue(L, shared_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) == LUA_TUSERDATA &&
            lua_rawlen(L, -1) == sizeof(titan_bt_cache)) {
        old_cache = (titan_bt_cache *)lua_touserdata(L, -1);
    }
    lua_pushvalue(L, shared_key_idx);
    lua_pushvalue(L, cache_idx);
    lua_rawset(L, LUA_REGISTRYINDEX);

    /* No Lua API calls that can allocate/throw happen from here until return. */
    if (shared == NULL) {
        uintptr_t self_base =
            titan_bt_image_base(titan_cast_func(const void *, &titan_bt_create_and_warm));
        shared = titan_bt_alloc_shared(
            titan_bt_create_and_warm, titan_bt_cache_gc, self_base, pinned);
    } else if (retain) {
        titan_bt_shared_retain(shared);
    }
    cache->shared = shared;
    if (old_cache != NULL) {
        titan_bt_shared *old_shared = old_cache->shared;
        old_cache->shared = NULL;
        titan_bt_shared_release(old_shared);
    }
    lua_settop(L, top);
    return shared;
}

static titan_bt_shared *titan_bt_current_shared(lua_State *L) {
    int top = lua_gettop(L);
    titan_bt_shared *shared = NULL;
    if (!lua_checkstack(L, 2)) return NULL;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) == LUA_TUSERDATA &&
            lua_rawlen(L, -1) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, -1);
        shared = cache->shared;
    }
    lua_settop(L, top);
    return shared;
}

static titan_bt_shared *titan_bt_ensure_slot(lua_State *L) {
    int top = lua_gettop(L);
    int state_key_idx, shared_key_idx;
    int stale = 0;
    titan_bt_shared *shared;
    if (!lua_checkstack(L, 6)) return NULL;

    /* Pre-push keys before borrowing `shared` (XP-6) and verify the legacy
    ** ABI-2 slot still matches uv[1] (XP-1). */
    lua_pushliteral(L, TITAN_BT_STATE_KEY);
    state_key_idx = top + 1;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    shared_key_idx = top + 2;

    shared = titan_bt_current_valid_shared(L, state_key_idx, shared_key_idx, &stale);
    if (shared != NULL) {
        lua_settop(L, top);
        return shared;
    }
    if (stale && titan_state_closing(L)) {
        /* Detach stale v2 holder on close without disturbing legacy slot. */
        titan_bt_detach_v2_by_key(L, shared_key_idx);
    }
    lua_settop(L, top);
    /* XP-4: never acquire a new native holder once lua_close has started. */
    if (titan_state_closing(L)) return NULL;
    return titan_bt_install_cache(L, NULL, 0, 0);
}

static struct backtrace_state *titan_backtrace_state(lua_State *L) {
    titan_bt_shared *shared = titan_bt_ensure_slot(L);
    titan_bt_snapshot *snap;
    if (shared == NULL) return NULL;

    /* Lock-free fast path (XP-3): acquire `current`, then verify its embedded
    ** generation against the monotonically increasing `shared->generation`.
    ** Any reader starting after an invalidation returned observes the bumped
    ** generation and rejects any stale pointer. */
    snap = __atomic_load_n(&shared->current, __ATOMIC_ACQUIRE);
    if (snap != NULL &&
            snap->generation == __atomic_load_n(&shared->generation, __ATOMIC_ACQUIRE)) {
        return (struct backtrace_state *)snap->state;
    }

    titan_bt_lock(&shared->init_lock);
    for (;;) {
        uint64_t gen;
        void *raw_state;
        snap = __atomic_load_n(&shared->current, __ATOMIC_ACQUIRE);
        gen = __atomic_load_n(&shared->generation, __ATOMIC_SEQ_CST);
        if (snap != NULL && snap->generation == gen) {
            titan_bt_unlock(&shared->init_lock);
            return (struct backtrace_state *)snap->state;
        }
        __atomic_store_n(&shared->current, (titan_bt_snapshot *)NULL, __ATOMIC_SEQ_CST);

        /* XP-7: acquire recoverable publication storage BEFORE the irreversible
        ** create_state() allocation so OOM never strands an unpublished state. */
        snap = (titan_bt_snapshot *)malloc(sizeof(titan_bt_snapshot));
        if (snap == NULL) {
            titan_bt_unlock(&shared->init_lock);
            return NULL;
        }
        raw_state = shared->create_state();
        if (raw_state == NULL) {
            free(snap);
            titan_bt_unlock(&shared->init_lock);
            return NULL;
        }
        snap->state = raw_state;
        snap->generation = gen;
        snap->next = shared->snapshots;
        shared->snapshots = snap;

        if (__atomic_load_n(&shared->generation, __ATOMIC_SEQ_CST) != gen) {
            continue;
        }
        __atomic_store_n(&shared->current, snap, __ATOMIC_SEQ_CST);
        if (__atomic_load_n(&shared->generation, __ATOMIC_SEQ_CST) == gen) {
            titan_bt_unlock(&shared->init_lock);
            return (struct backtrace_state *)snap->state;
        }
        __atomic_store_n(&shared->current, (titan_bt_snapshot *)NULL, __ATOMIC_SEQ_CST);
    }
}

/* Return a shareable holder whose create_state AND cache_gc callbacks reside
** in an OS-pinned image guaranteed to outlive both parent and detached children
** (XP-2). Pre-pushes all registry keys before borrowing any holder (XP-6),
** honors pending legacy ABI-2 clears (XP-1), and fails closed during close
** (XP-4) or when permanence cannot be established. */
void *titan_backtrace_shared_handle(lua_State *L) {
    int top = lua_gettop(L);
    int state_key_idx, shared_key_idx, libs_key_idx;
    int stale = 0;
    titan_bt_shared *existing;
    uintptr_t self_base = 0;
    titan_bt_shared *fresh;
    if (titan_state_closing(L) || !lua_checkstack(L, 8)) return NULL;

    lua_pushliteral(L, TITAN_BT_STATE_KEY);
    state_key_idx = top + 1;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    shared_key_idx = top + 2;
    lua_pushliteral(L, TITAN_LIBS_KEY);
    libs_key_idx = top + 3;

    if (titan_state_closing(L)) {
        lua_settop(L, top);
        return NULL;
    }

    existing = titan_bt_current_valid_shared(L, state_key_idx, shared_key_idx, &stale);
    if (stale) {
        /* Detach stale pre-plugin v2 holder without disturbing a refilled
        ** post-plugin legacy userdata; fall through to bind a fresh holder. */
        titan_bt_detach_v2_by_key(L, shared_key_idx);
        existing = NULL;
    }

    if (existing != NULL &&
            __atomic_load_n(&existing->pinned, __ATOMIC_ACQUIRE) &&
            existing->cache_gc != NULL) {
        lua_settop(L, top);
        return (void *)existing;
    }

    /* If the state already has a warm local holder created by a permanent image
    ** (main executable or a provider in TITAN_LIBS_KEY), promote it in place so
    ** both create_state and cache_gc live in that pinned image, without pinning
    ** any transient _CLIBS DSO and without GC-capable Lua calls (XP-2 / XP-6). */
    if (existing != NULL && existing->create_state != NULL &&
            existing->cache_gc != NULL) {
        const void *fn_addr = titan_cast_func(const void *, existing->create_state);
        uintptr_t owner_base = existing->owner_base;
        void *owner_lib = titan_bt_find_in_libs_by_key(
            L, libs_key_idx, fn_addr, owner_base);
        int known_perm = titan_bt_is_main_executable(fn_addr) ||
            owner_lib != NULL;
        if (known_perm && titan_bt_pin_image(fn_addr, &owner_base)) {
            int added_new;
            /* Record the holder's own image first so matching it in
            ** TITAN_LIBS_KEY does not trigger a redundant rebuild. */
            titan_bt_spin_lock(&existing->perm_lock);
            (void)titan_bt_perm_add_locked(existing, owner_lib, owner_base);
            titan_bt_spin_unlock(&existing->perm_lock);
            added_new = titan_bt_seed_perm_from_libs_by_key(
                L, libs_key_idx, existing);
            /* XP-9: if a warm local holder learns of previously unrecorded
            ** TITAN_LIBS_KEY handles during one-time promotion, invalidate its
            ** pre-promotion snapshot once before sharing it. */
            if (added_new &&
                    __atomic_load_n(&existing->current, __ATOMIC_ACQUIRE) != NULL) {
                titan_bt_spin_lock(&existing->perm_lock);
                __atomic_fetch_add(&existing->generation, (uint64_t)1,
                                   __ATOMIC_SEQ_CST);
                __atomic_store_n(&existing->current, (titan_bt_snapshot *)NULL,
                                 __ATOMIC_SEQ_CST);
                titan_bt_spin_unlock(&existing->perm_lock);
                titan_bt_invalidate_legacy_if_userdata(
                    L, state_key_idx, shared_key_idx);
            }
            __atomic_store_n(&existing->pinned, 1, __ATOMIC_RELEASE);
            lua_settop(L, top);
            return (void *)existing;
        }
    }

    /* Otherwise bind a fresh shareable holder (both create_state and cache_gc)
    ** to this titan.lua image if we can OS-pin it; leave any transient user
    ** _CLIBS DSO unpinned and unshared. */
    if (!titan_bt_pin_image(
            titan_cast_func(const void *, &titan_bt_create_and_warm), &self_base)) {
        lua_settop(L, top);
        return NULL;
    }
    fresh = titan_bt_install_cache(L, NULL, 0, 0);
    if (fresh == NULL) {
        lua_settop(L, top);
        return NULL;
    }
    fresh->owner_base = self_base;
    (void)titan_bt_seed_perm_from_libs_by_key(L, libs_key_idx, fresh);
    titan_bt_spin_lock(&fresh->perm_lock);
    (void)titan_bt_perm_add_locked(fresh, NULL, self_base);
    titan_bt_spin_unlock(&fresh->perm_lock);
    __atomic_store_n(&fresh->pinned, 1, __ATOMIC_RELEASE);
    lua_settop(L, top);
    return (void *)fresh;
}

void titan_backtrace_inherit(lua_State *L, void *raw) {
    titan_bt_shared *shared = (titan_bt_shared *)raw;
    if (shared == NULL || titan_state_closing(L)) return;
    if (!__atomic_load_n(&shared->pinned, __ATOMIC_ACQUIRE) ||
            shared->cache_gc == NULL) {
        return;
    }
    (void)titan_bt_install_cache(L, shared, 1, 1);
}

int titan_backtrace_snapshot_info(lua_State *L, lua_Integer *generation,
                                  lua_Integer *snapshot_id) {
    titan_bt_shared *shared = titan_bt_current_shared(L);
    titan_bt_snapshot *snap;
    uint64_t gen;
    if (shared == NULL) {
        if (generation != NULL) *generation = -1;
        if (snapshot_id != NULL) *snapshot_id = 0;
        return 0;
    }
    snap = __atomic_load_n(&shared->current, __ATOMIC_ACQUIRE);
    gen = __atomic_load_n(&shared->generation, __ATOMIC_ACQUIRE);
    if (generation != NULL) *generation = (lua_Integer)gen;
    if (snapshot_id != NULL) *snapshot_id = (lua_Integer)(uintptr_t)snap;
    return 1;
}

/* Detach this Lua state from its v2 holder and clear the legacy ABI-2 slot.
** Pre-pushes keys before touching cache->shared (XP-6). Detaching instead of
** mutating a shared parent holder ensures a child's _CLIBS dlclose cannot
** expose an unloaded image to its parent. */
/* Implementation notes: doc/implementation/error-handling.md#backtrace-state-invalidation */
void titan_invalidate_backtrace_state(lua_State *L) {
    int top = lua_gettop(L);
    int state_key_idx, shared_key_idx;
    if (!lua_checkstack(L, 4)) return;
    lua_pushliteral(L, TITAN_BT_STATE_KEY);
    state_key_idx = top + 1;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    shared_key_idx = top + 2;

    lua_pushvalue(L, state_key_idx);
    lua_pushnil(L);
    lua_rawset(L, LUA_REGISTRYINDEX);

    titan_bt_detach_v2_by_key(L, shared_key_idx);
    lua_settop(L, top);
}

/* Called by generated luaopen_* with the opener's own code address. Judges
** permanence and snapshot membership from the actual OS image rather than
** Lua's ":preload:" marker (XP-2 / XP-5). Pre-pushes registry keys before
** borrowing `shared` (XP-6), and invalidates any per-state legacy ABI-2
** userdata before returning on a family-known image (XP-1). */
void titan_backtrace_on_open(lua_State *L, const void *opener) {
    int top = lua_gettop(L);
    int state_key_idx, shared_key_idx, libs_key_idx;
    int stale = 0;
    uintptr_t base = titan_bt_image_base(opener);
    titan_bt_shared *shared;
    void *state_lib;
    if (base != 0 && titan_bt_is_main_executable(opener)) return;
    if (!lua_checkstack(L, 8)) {
        titan_invalidate_backtrace_state(L);
        return;
    }

    lua_pushliteral(L, TITAN_BT_STATE_KEY);
    state_key_idx = top + 1;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    shared_key_idx = top + 2;
    lua_pushliteral(L, TITAN_LIBS_KEY);
    libs_key_idx = top + 3;

    shared = titan_bt_current_valid_shared(L, state_key_idx, shared_key_idx, &stale);

    if (shared != NULL && base != 0) {
        int known = (base == shared->owner_base);
        if (!known) {
            titan_bt_spin_lock(&shared->perm_lock);
            {
                size_t i;
                for (i = 0; i < shared->perm_count; i++) {
                    if (shared->perm_images[i].base == base) {
                        known = 1;
                        break;
                    }
                }
            }
            titan_bt_spin_unlock(&shared->perm_lock);
        }
#if defined(__APPLE__)
        if (!known) {
            Dl_info info;
            if (opener != NULL && dladdr(opener, &info) != 0 &&
                    info.dli_fname != NULL && info.dli_fname[0] != '\0') {
                void *h = dlopen(info.dli_fname, RTLD_LAZY | RTLD_NOLOAD);
                if (h != NULL) {
                    titan_bt_spin_lock(&shared->perm_lock);
                    {
                        size_t i;
                        for (i = 0; i < shared->perm_count; i++) {
                            if (shared->perm_images[i].handle == h) {
                                shared->perm_images[i].base = base;
                                known = 1;
                                break;
                            }
                        }
                    }
                    titan_bt_spin_unlock(&shared->perm_lock);
                    dlclose(h);
                }
            }
        }
#endif
        if (known) {
            titan_bt_invalidate_legacy_if_userdata(L, state_key_idx, shared_key_idx);
            lua_settop(L, top);
            return;
        }
    }

    state_lib = titan_bt_find_in_libs_by_key(L, libs_key_idx, opener, base);
    lua_settop(L, top);
    if (state_lib != NULL) {
        titan_bt_on_permanent_load(L, state_lib, base);
        return;
    }

    titan_invalidate_backtrace_state(L);
}
#endif

#if defined(TITAN_HAVE_LIBBACKTRACE) || defined(TITAN_TARGET_BROWSER)
/* TITAN_ENTRY_TAG must match coder.lua's: every generated Lua entry-wrapper C
** symbol carries this substring, marking a Lua->Titan boundary in the native
** stack. (The native functions a wrapper invokes are *_titan / *_titanstatic /
** *_titanmethod / *_boundmethod and do NOT contain it.) */
#define TITAN_ENTRY_TAG "titanentry"
#endif

#ifdef TITAN_HAVE_LIBBACKTRACE
static const char *titan_basename(const char *path) {
    const char *slash = path ? strrchr(path, '/') : NULL;
#if defined(_WIN32)
    const char *backslash = path ? strrchr(path, '\\') : NULL;
    if (backslash != NULL && (slash == NULL || backslash > slash))
        slash = backslash;
#endif
    return slash ? slash + 1 : path;
}

/* The maintained list of Lua 5.5 source filenames (core + libraries). A native
** frame whose DWARF filename ends in one of these is a Lua interpreter or
** standard-library frame: it is DROPPED from the native side, because the Lua
** activations it ran are already enumerated, with names, from the CallInfo
** chain (a pure-Lua frame as `src:line:`, a Lua C-function as `[C]:`). Dropping
** the *library* files specifically prevents double-counting a Lua C-function
** that would otherwise appear both here and as its CallInfo `[C]` frame. */
static const char *const titan_lua_sources[] = {
    /* core */
    "lvm.c", "ldo.c", "lapi.c", "lgc.c", "ldebug.c", "lstate.c", "lfunc.c",
    "ltable.c", "lobject.c", "lstring.c", "ltm.c", "lmem.c", "lzio.c",
    "lctype.c", "lopcodes.c", "lcode.c", "lparser.c", "llex.c", "lundump.c",
    "ldump.c",
    /* libraries */
    "lauxlib.c", "lbaselib.c", "lstrlib.c", "ltablib.c", "lmathlib.c",
    "liolib.c", "loslib.c", "lcorolib.c", "ldblib.c", "lutf8lib.c", "loadlib.c",
    "linit.c",
    NULL
};

static int titan_is_lua_source(const char *base) {
    int i;
    if (base == NULL) return 0;
    for (i = 0; titan_lua_sources[i] != NULL; i++) {
        if (strcmp(base, titan_lua_sources[i]) == 0) return 1;
    }
    return 0;
}

/* One captured native frame that survived filtering: either a Titan native
** function (a `.titan`-attributed frame) or a Titan entry-wrapper boundary
** (`is_entry`). The interpreter, libraries, runtime and unsymbolized frames are
** dropped at capture time and never reach this array. The raw DWARF base
** filename / line / symbol are kept (not preformatted) so the merge can look the
** symbol up in registry[TITAN_NAMES_KEY] and substitute the qualified Titan
** source name — which the collect callback cannot do (it has no lua_State). */
typedef struct {
    char base[256];   /* DWARF base filename, e.g. "test.titan" */
    char function[256]; /* the (mangled) C symbol name */
    int lineno;       /* DWARF line of the current execution point */
    int is_entry;     /* nonzero: this frame is an entry-wrapper boundary */
} titan_native_frame;

#define TITAN_MAX_NATIVE 512

typedef struct {
    titan_native_frame *frames;
    int n;
    int cap;
} titan_native_stack;
typedef titan_native_stack TitanTraceStorage;

/* Implementation notes: doc/implementation/error-handling.md#libbacktrace-and-frame-merging */
static int titan_bt_collect_cb(void *data, uintptr_t pc, const char *filename,
                               int lineno, const char *function) {
    titan_native_stack *st = (titan_native_stack *)data;
    const char *base;
    int is_titan, is_entry;
    (void)pc;
    if (st->n >= st->cap) return 0;             /* full: stop collecting */
    if (filename == NULL) return 0;             /* unsymbolized: drop */
    base = titan_basename(filename);
    if (strstr(filename, "titan-runtime/")
#if defined(_WIN32)
            || strstr(filename, "titan-runtime\\")
#endif
            ) return 0;  /* runtime: drop */
    if (titan_is_lua_source(base)) return 0;    /* Lua core/library: drop */
    is_entry = (function != NULL && strstr(function, TITAN_ENTRY_TAG) != NULL);
    /* A surviving frame is a Titan frame iff its source is a .titan chunk
    ** (post-#line) or it is recognizably an entry wrapper by symbol name. */
    is_titan = is_entry;
    if (!is_titan) {
        size_t blen = base ? strlen(base) : 0;
        if (blen >= 6 && strcmp(base + blen - 6, ".titan") == 0) is_titan = 1;
    }
    if (!is_titan) return 0;                     /* not a Titan frame: drop */
    {
        titan_native_frame *f = &st->frames[st->n++];
        f->is_entry = is_entry;
        f->lineno = lineno;
        snprintf(f->base, sizeof(f->base), "%s", base ? base : "?");
        snprintf(f->function, sizeof(f->function), "%s",
                 function ? function : "?");
    }
    return 0;
}

/* Keep this capture at the historical depth; backtrace_full's skip is
** unchanged. Storage is supplied by the common CallInfo merge. */
static size_t titan_trace_capture(lua_State *L, TitanTraceStorage *st) {
    struct backtrace_state *state = titan_backtrace_state(L);
    if (state == NULL) return 0;
    backtrace_full(state, 1, titan_bt_collect_cb, titan_bt_error, st);
    return (size_t)st->n;
}


#endif

#if defined(TITAN_HAVE_LIBBACKTRACE) || defined(TITAN_TARGET_BROWSER)
#ifdef TITAN_BUILD_ABI3
typedef struct {
    size_t length;
    char symbol[256];
    char file[256];
} TitanTraceParent;

/* Only the private linkage spelling of a generated outline is eligible.
** A user-visible name or an unregistered ordinary symbol is not authority. */
static size_t titan_outline_stem(const char *sym, size_t n) {
    static const char marker[] = "__protected_";
    size_t digits = n;
    while (digits && sym[digits - 1] >= '0' && sym[digits - 1] <= '9')
        --digits;
    if (digits == n || sym[digits] == '0' || digits <= sizeof(marker) - 1 ||
        memcmp(sym + digits - (sizeof(marker) - 1), marker, sizeof(marker) - 1))
        return 0;
    return digits - (sizeof(marker) - 1);
}
#else
typedef int TitanTraceParent;
#endif

/* Return the registered symbol's length (zero on a miss). Exact registration
** wins; only a verified ordinary stem can name an outline. Remain stack-neutral
** while the caller has a luaL_Buffer open at the top. */
static size_t titan_trace_name(lua_State *L, const char *sym, char *out, size_t size) {
    int top = lua_gettop(L);
    size_t length = strlen(sym), found = 0;
    const char *display = sym;
    lua_pushliteral(L, TITAN_NAMES_KEY);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_istable(L, -1)) {
        lua_pushlstring(L, sym, length);
        lua_rawget(L, -2);
#ifdef TITAN_BUILD_ABI3
        if (lua_type(L, -1) != LUA_TSTRING) {
            length = titan_outline_stem(sym, length);
            if (length) {
                lua_pop(L, 1);
                lua_pushlstring(L, sym, length);
                lua_rawget(L, -2);
            }
        }
#endif
        if (lua_type(L, -1) == LUA_TSTRING) {
            display = lua_tostring(L, -1);
            found = length;
        }
    }
    if (out) snprintf(out, size, "%s", display);
    lua_settop(L, top);
    return found;
}

/* Consume at most one matching administrative partner. A skipped outline
** starts a fresh match for its own caller; a skipped ordinary frame does not.
** The pending match is local to a single native run between entry sentinels. */
static int titan_qualified_name(lua_State *L, TitanTraceParent *parent,
                                const char *sym, const char *base,
                                char *out, size_t size) {
    size_t n = titan_trace_name(L, sym, out, size);
#ifdef TITAN_BUILD_ABI3
    int skip = n && n == parent->length && !memcmp(parent->symbol, sym, n) &&
        (!strcmp(parent->file, base) || !strcmp(parent->file, "?") || !strcmp(base, "?"));
    parent->length = 0;
    if (n && sym[n] && n <= sizeof(parent->symbol)) {
        memcpy(parent->symbol, sym, n);
        snprintf(parent->file, sizeof(parent->file), "%s", base);
        parent->length = n;
    }
    return !skip;
#else
    (void)n;
    (void)parent;
    (void)base;
    return 1;
#endif
}
#endif

#ifdef TITAN_HAVE_LIBBACKTRACE

typedef struct {
    int is_entry;
} titan_entry_probe;

static void titan_entry_syminfo_cb(void *data, uintptr_t pc,
                                   const char *symname, uintptr_t symval,
                                   uintptr_t symsize) {
    titan_entry_probe *probe = (titan_entry_probe *)data;
    (void)pc; (void)symval; (void)symsize;
    if (symname != NULL && strstr(symname, TITAN_ENTRY_TAG) != NULL) {
        probe->is_entry = 1;
    }
}

static int titan_trace_cfunction_is_entry(lua_State *L, lua_CFunction fn) {
    struct backtrace_state *state;
    titan_entry_probe probe;
    probe.is_entry = 0;
    state = titan_backtrace_state(L);
    if (state == NULL) return 0;
    backtrace_syminfo(state,
                      (uintptr_t)titan_cast_func(void *, fn),
                      titan_entry_syminfo_cb, titan_bt_error, &probe);
    return probe.is_entry;
}

static int titan_trace_frame_is_entry(const TitanTraceStorage *st, size_t i) {
    return st->frames[i].is_entry;
}

static int titan_trace_format_frame(lua_State *L, const TitanTraceStorage *st,
                                     size_t i, TitanTraceParent *parent,
                                     char *out, size_t size) {
    const titan_native_frame *f = &st->frames[i];
    char name[256];
    if (!titan_qualified_name(L, parent, f->function, f->base, name, sizeof(name)))
        return 0;
    snprintf(out, size, "%s:%d: in %s", f->base, f->lineno, name);
    return 1;
}
#elif defined(TITAN_TARGET_BROWSER)
typedef struct {
    int status;
    int truncated;
} TitanTraceStorage;

static TitanBrowserTraceBuffer titan_browser_trace_buffer;
static int titan_browser_trace_in_use;

static size_t titan_trace_capture(lua_State *L, TitanTraceStorage *st) {
    uint32_t i, count = 0;
    if (st->status == 2) return 0; /* nested attempt: never touch owned storage */
    st->status = titan_browser_trace_capture(&titan_browser_trace_buffer,
        TITAN_BROWSER_TRACE_CAPACITY);
    if (st->status != 0) return 0;
    st->truncated = (titan_browser_trace_buffer.flags &
        TITAN_BROWSER_TRACE_TRUNCATED) != 0;
    for (i = 0; i < titan_browser_trace_buffer.count; i++) {
        TitanBrowserTraceRecord *record = &titan_browser_trace_buffer.records[i];
        char base[TITAN_BROWSER_TRACE_FILE_BYTES];
        char symbol[TITAN_BROWSER_TRACE_SYMBOL_BYTES];
        uint32_t line;
        int entry, titan;
        (void)titan_browser_trace_symbolize(record, base, sizeof(base),
            symbol, sizeof(symbol), &line);
        entry = strstr(symbol, TITAN_ENTRY_TAG) != NULL;
        titan = entry || titan_trace_name(L, symbol, NULL, 0);
        if (!titan) {
            /* The adapter gives a frame a `.titan` basename or none, so a C
            ** or Lua function is dropped here without a list of its files. */
            size_t length = strlen(base);
            titan = length >= 6 && strcmp(base + length - 6, ".titan") == 0;
        }
        if (!titan) continue;
        if (entry) record->flags |= TITAN_BROWSER_TRACE_ENTRY;
        titan_browser_trace_buffer.records[count++] = *record;
    }
    return count;
}

static int titan_trace_frame_is_entry(const TitanTraceStorage *st, size_t i) {
    (void)st;
    return (titan_browser_trace_buffer.records[i].flags &
        TITAN_BROWSER_TRACE_ENTRY) != 0;
}

static int titan_trace_format_frame(lua_State *L, const TitanTraceStorage *st,
                                     size_t i, TitanTraceParent *parent,
                                     char *out, size_t size) {
    char base[TITAN_BROWSER_TRACE_FILE_BYTES];
    char symbol[TITAN_BROWSER_TRACE_SYMBOL_BYTES], name[256];
    uint32_t line;
    (void)st;
    (void)titan_browser_trace_symbolize(&titan_browser_trace_buffer.records[i],
        base, sizeof(base), symbol, sizeof(symbol), &line);
    if (!titan_qualified_name(L, parent, symbol, base, name, sizeof(name)))
        return 0;
    if (line > 0)
        snprintf(out, size, "%s:%u: in %s", base, (unsigned)line, name);
    else
        snprintf(out, size, "%s: in %s", base, name);
    return 1;
}

static int titan_trace_cfunction_is_entry(lua_State *L, lua_CFunction fn) {
    int top = lua_gettop(L), entry = 0;
    lua_pushliteral(L, TITAN_ENTRIES_KEY);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_istable(L, -1)) {
        lua_pushcfunction(L, fn);
        lua_rawget(L, -2);
        entry = lua_toboolean(L, -1);
    }
    lua_settop(L, top);
    return entry;
}
#endif

#if defined(TITAN_HAVE_LIBBACKTRACE) || defined(TITAN_TARGET_BROWSER)

/* Consume the next native Titan run up to and including its entry-wrapper
** sentinel. Entry-wrapper frames are boundary markers only (consumed, never
** emitted); native function frames are appended in order. Returns nonzero if an
** entry sentinel was consumed, proving this run corresponds to a Lua-visible
** Titan entry-wrapper CallInfo. */
static int titan_drain_native_run(lua_State *L, luaL_Buffer *buf,
                                  TitanTraceStorage *st, size_t n, size_t *ni,
                                  int *wrote_any) {
    int consumed_entry = 0;
    TitanTraceParent parent = {0};
    while (*ni < n) {
        int was_entry = titan_trace_frame_is_entry(st, *ni);
        if (!was_entry) {
            char line[768];
            if (titan_trace_format_frame(L, st, *ni, &parent, line, sizeof(line)))
                titan_bt_addframe(buf, wrote_any, line);
        } else {
            consumed_entry = 1;
        }
        (*ni)++;
        if (was_entry) break;
    }
    return consumed_entry;
}

/* Build ONE intermingled, innermost->outer trace mixing pure-Lua and Titan
** frames in call order. The CallInfo chain is the backbone: it
** enumerates every Lua activation (so a single native luaV_execute correctly
** expands into the multiple Lua frames it ran). The native libbacktrace stack
** supplies only the Titan native frames, spliced in at the entry-wrapper
** boundaries.
**
** Alignment: walk both stacks innermost->outer in lockstep. Each native Titan
** run ends at an entry-wrapper sentinel. The deepest (innermost) run is drained
** before the first CallInfo so the error site leads the trace; the very next
** Titan entry-wrapper CallInfo is then suppressed as already represented. For
** later C-level CallInfos, we first identify whether the C function really is a
** generated Titan entry wrapper (by symbolizing its lua_CFunction pointer and
** looking for TITAN_ENTRY_TAG). Genuine Lua C-functions are emitted as `[C]`;
** Titan entry wrappers drain exactly one native run and are themselves hidden.
** Pure-Lua CallInfo frames are emitted directly with src:line:in name.
**
** Trampoline collapse: each logical Titan call lands TWO native frames — the
** generated entry-wrapper (sentinel `titanentry`) and the native function it
** invokes. The entry-wrapper is a BOUNDARY MARKER ONLY: it still delimits a
** native run in the splice (`is_entry` terminates a drain), but it is NEVER
** emitted as a visible frame. Only the native function frame is shown (it
** carries the current execution line), so each Lua->Titan / method / closure
** call becomes a SINGLE Titan frame. Each emitted native frame's mangled C
** symbol is replaced by its qualified Titan source name from
** registry[TITAN_NAMES_KEY] (titan_qualified_name), falling back to the raw
** symbol if absent.
*/
static void titan_push_unified_trace(lua_State *L, luaL_Buffer *buf
#ifdef TITAN_TARGET_BROWSER
    , int capture_status
#endif
) {
#ifdef TITAN_HAVE_LIBBACKTRACE
    titan_native_frame frames[TITAN_MAX_NATIVE];
    TitanTraceStorage st = { frames, 0, TITAN_MAX_NATIVE };
#else
    TitanTraceStorage st = { capture_status, 0 };
#endif
    size_t ni = 0;       /* next un-emitted native frame index */
    size_t n;
    int wrote_any = 0;
    int suppress_next_entry = 0;
    int level = 1;       /* skip errorhandler's own CallInfo (level 0) */
    lua_Debug ar;

    n = titan_trace_capture(L, &st);

    /* Drain the deepest native Titan run (the error site) before any CallInfo
    ** so the innermost Titan frames lead. Entry-wrapper frames are boundary
    ** markers only (consumed, never emitted); only native functions are shown. */
    suppress_next_entry =
        titan_drain_native_run(L, buf, &st, n, &ni, &wrote_any);

    while (lua_getstack(L, level++, &ar)) {
#ifdef TITAN_TARGET_BROWSER
        if (st.status != 0 && level > (int)TITAN_BROWSER_TRACE_CAPACITY + 1) {
            st.truncated = 1;
            break;
        }
#endif
        lua_CFunction cfunc = NULL;
        int is_titan_entry = 0;
        lua_getinfo(L, "Slntf", &ar);           /* pushes function */
        if (ar.what != NULL && ar.what[0] == 'C') {
            cfunc = lua_tocfunction(L, -1);
            is_titan_entry = (cfunc != NULL && titan_trace_cfunction_is_entry(L, cfunc));
        }
        lua_pop(L, 1);                          /* pop function from "f" */
        if (ar.what != NULL && ar.what[0] == 'C') {
            if (is_titan_entry) {
                if (suppress_next_entry) {
                    suppress_next_entry = 0;    /* deepest run already drained */
                } else if (ni < n) {
                    titan_drain_native_run(L, buf, &st, n, &ni, &wrote_any);
                }
                /* entry-wrapper CallInfo is a boundary marker only */
            } else {
                char line[512], nm[256];
                snprintf(line, sizeof(line), "%s: in %s",
                         ar.short_src, titan_funcname(&ar, nm, sizeof(nm)));
                titan_bt_addframe(buf, &wrote_any, line);
            }
        } else {
            /* A pure-Lua activation: src:line: in name. */
            char line[512], nm[256];
            const char *fn = titan_funcname(&ar, nm, sizeof(nm));
            if (ar.currentline > 0) {
                snprintf(line, sizeof(line), "%s:%d: in %s",
                         ar.short_src, ar.currentline, fn);
            } else {
                snprintf(line, sizeof(line), "%s: in %s",
                         ar.short_src, fn);
            }
            titan_bt_addframe(buf, &wrote_any, line);
        }
        if (ar.istailcall) {
            titan_bt_addframe(buf, &wrote_any, "(...tail calls...)");
        }
    }

    /* Defensive: any native Titan frames the CallInfo walk did not consume
    ** (e.g. native depth exceeding the Lua-visible boundaries) still appear.
    ** Entry-wrapper boundary markers remain suppressed. */
    while (ni < n)
        titan_drain_native_run(L, buf, &st, n, &ni, &wrote_any);
#ifdef TITAN_TARGET_BROWSER
    if (st.status != 0)
        titan_bt_addframe(buf, &wrote_any, st.status == 1
            ? "(native Titan frames unavailable: trace table not loaded)"
            : "(native Titan frames unavailable: capture failed)");
    if (st.truncated)
        titan_bt_addframe(buf, &wrote_any, "(...native frames truncated...)");
#endif
}
#endif
#ifndef TITAN_HAVE_LIBBACKTRACE
void titan_invalidate_backtrace_state(lua_State *L) {
    (void)L;  /* no cached state to reset */
}
void titan_backtrace_on_open(lua_State *L, const void *opener) {
    (void)L; (void)opener;
}
void *titan_backtrace_shared_handle(lua_State *L) {
    (void)L;
    return NULL;
}
void titan_backtrace_inherit(lua_State *L, void *shared) {
    (void)L; (void)shared;
}
int titan_backtrace_snapshot_info(lua_State *L, lua_Integer *generation,
                                  lua_Integer *snapshot_id) {
    (void)L;
    if (generation != NULL) *generation = -1;
    if (snapshot_id != NULL) *snapshot_id = 0;
    return 0;
}
#endif

void *loadsym (lua_State *L, void *lib, const char *sym) {
#if defined(TITAN_TARGET_BROWSER)
    (void)lib; (void)sym;
    luaL_error(L, "browser target symbol lookup requires an explicit provider symbol table");
    return NULL;
#elif defined(_WIN32)
    void *f;
    if (lib == NULL) luaL_error(L, "Windows Titan symbol lookup requires an explicit provider");
    f = titan_cast_func(void *, GetProcAddress((HMODULE)lib, sym));
    if (f == NULL) {
        titan_win_loader_error(L, "cannot resolve symbol", sym, GetLastError());
        lua_error(L);
    }
    return f;
#else
    void *f = dlsym(lib, sym);
    if(f == NULL) luaL_error(L, dlerror());
    return f;
#endif
}

static void *titan_find_module_symbol(TitanModuleProvider provider,
                                      const char *sym, const char **error) {
    void *raw;
    *error = NULL;
    if (provider.symbols != NULL) {
        raw = provider.symbols(sym);
        if (raw == NULL) *error = "symbol not found in canonical module";
        return raw;
    }
    if (provider.handle == NULL) {
        *error = "module provider is unavailable";
        return NULL;
    }
#if defined(TITAN_TARGET_BROWSER)
    *error = "browser target symbol lookup requires an explicit provider symbol table";
    raw = NULL;
#elif defined(_WIN32)
    raw = titan_cast_func(void *, GetProcAddress((HMODULE)provider.handle, sym));
    if (raw == NULL) *error = "export not found in Windows provider";
#else
    dlerror();
    raw = dlsym(provider.handle, sym);
    if (raw == NULL) *error = dlerror();
#endif
    return raw;
}

void *titan_module_symbol(lua_State *L, TitanModuleProvider provider,
                          const char *sym) {
    const char *error;
    void *raw = titan_find_module_symbol(provider, sym, &error);
    if (raw == NULL)
        luaL_error(L, "Titan module provider is missing symbol '%s': %s",
            sym, error ? error : "symbol not found");
    return raw;
}

void titan_check_module_abi(lua_State *L, TitanModuleProvider provider,
                            const char *sym, const char *file) {
#if defined(_WIN32)
    int top = lua_gettop(L);
    const char *error;
    const char *query;
    void *raw;
    luaL_checkstack(L, 1, "checking the Windows Titan ABI");
    query = lua_pushfstring(L, "%s_value", sym);
    raw = titan_find_module_symbol(provider, query, &error);
    titan_check_abi_entry(L, raw, query, file, error);
    lua_settop(L, top);
#else
    const char *error;
    void *raw = titan_find_module_symbol(provider, sym, &error);
    titan_check_abi_entry(L, raw, sym, file, error);
#endif
}

#ifndef TITAN_BUILD_ABI3
/* The generated verifier uses only these three primitives. Do not resolve
** them through mutable Lua globals: ordinary Lua code may replace error/next
** without changing the checks needed before entering native Titan code. */
static int titan_compatibility_type(lua_State *L) {
    lua_pushstring(L, lua_typename(L, lua_type(L, 1)));
    return 1;
}

static int titan_compatibility_next(lua_State *L) {
    luaL_checktype(L, 1, LUA_TTABLE);
    lua_settop(L, 2);
    if (lua_next(L, 1)) return 2;
    lua_pushnil(L);
    return 1;
}

static int titan_compatibility_error(lua_State *L) {
    lua_settop(L, 1);
    return lua_error(L);
}

static void titan_load_compatibility_chunk(lua_State *L, const char *source,
                                          size_t size, const char *name) {
    if (luaL_loadbufferx(L, source, size, name, "t") != LUA_OK)
        lua_error(L);
    lua_createtable(L, 0, 3);
    lua_pushcfunction(L, titan_compatibility_type);
    lua_setfield(L, -2, "type");
    lua_pushcfunction(L, titan_compatibility_next);
    lua_setfield(L, -2, "next");
    lua_pushcfunction(L, titan_compatibility_error);
    lua_setfield(L, -2, "error");
    if (lua_setupvalue(L, -2, 1) == NULL) lua_pop(L, 1);
}

static void titan_check_compatibility_entry(lua_State *L, void *raw,
    const char *sym, const char *file, const char *verifier,
    size_t verifier_size, const char *error) {
    typedef int (*titan_metadata_fn)(lua_State *);
    int top = lua_gettop(L);
    const char *source;
    size_t size;
    luaL_checkstack(L, 10, "loading Titan compatibility metadata");
    if (raw == NULL) {
        luaL_error(L, "Titan compiled module '%s' is missing compatibility "
            "symbol '%s': %s", file, sym, error ? error : "symbol not found");
    }
    titan_metadata_fn fn = titan_cast_func(titan_metadata_fn, raw);
    if (fn(L) != 1 || lua_gettop(L) != top + 1
        || lua_type(L, -1) != LUA_TSTRING) {
        lua_settop(L, top);
        luaL_error(L, "Titan compiled module '%s' has invalid compatibility "
            "metadata '%s'", file, sym);
    }
    source = lua_tolstring(L, -1, &size);
    titan_load_compatibility_chunk(L, source, size, sym);
    lua_call(L, 0, 1);
    lua_remove(L, top + 1); /* source remains rooted until evaluation finishes */
    titan_load_compatibility_chunk(L, verifier, verifier_size,
        "Titan dependency compatibility verifier");
    lua_call(L, 0, 1);
    lua_insert(L, -2); /* verifier function, provider metadata */
    lua_call(L, 1, 0);
    lua_settop(L, top);
}

/* Implementation notes: doc/implementation/binary-compatibility.md#generated-exports-and-runtime-verification */
void titan_check_module_compatibility(lua_State *L, TitanModuleProvider provider,
    const char *sym, const char *file, const char *verifier,
    size_t verifier_size) {
    const char *error;
    void *raw = titan_find_module_symbol(provider, sym, &error);
    titan_check_compatibility_entry(L, raw, sym, file, verifier,
        verifier_size, error);
}
#else
int titan_runtime_key_equal(const TitanStringConst *a, const TitanStringConst *b) {
    return a->len == b->len &&
        (a->len == 0 || memcmp(a->data, b->data, a->len) == 0);
}

const TitanRuntimeSchema *titan_runtime_schema(const TitanRuntimeModule *module,
                                               const char *name) {
    size_t first = 0, end = module->schema_count;
    while (first < end) {
        size_t middle = first + (end - first) / 2;
        const TitanRuntimeSchema *schema = &module->schemas[middle];
        int order = strcmp(name, schema->name);
        if (order == 0) return schema;
        if (order < 0) end = middle;
        else first = middle + 1;
    }
    return NULL;
}

/* Each linked image has its own copy of the runtime. Use one Lua registry
** key across images, never a C static address. Only an actual module that
** entered runtime_begin can authorize native calls in this global state.
** Weak keys let failed initializers and their private code indexes die. */
#define TITAN_CALLABLE_OWNERS ((void *)(uintptr_t)UINT64_C(0x6e8af0db91e6bc53))

typedef struct TitanActivation {
    TitanModuleSymbols resolver;
    const TitanTransferModule *manifest;
    const TitanReflectionModule *reflection;
    const TitanCodecModule *codecs;
    ptrdiff_t level;
    int reflection_checked;
} TitanActivation;

static int titan_activation_close(lua_State *L) {
    /* The module above the guard may have been replaced by the error.
    ** Invalidation must not allocate, call a resolver or touch that slot. */
    Udata *guard = uvalue(s2v(L->ci->func.p + 1));
    setnilvalue(&guard->uv[1].uv);
    return 0;
}

static void titan_push_callable_owners(lua_State *L) {
    if (lua_rawgetp(L, LUA_REGISTRYINDEX, TITAN_CALLABLE_OWNERS) == LUA_TNIL) {
        lua_pop(L, 1);
        lua_newtable(L);
        lua_createtable(L, 0, 1);
        lua_pushliteral(L, "k");
        lua_setfield(L, -2, "__mode");
        lua_setmetatable(L, -2);
        /* A GC finalizer may have initialized another module meanwhile. */
        if (lua_rawgetp(L, LUA_REGISTRYINDEX, TITAN_CALLABLE_OWNERS) == LUA_TNIL) {
            lua_pop(L, 1);
            lua_pushvalue(L, -1);
            lua_rawsetp(L, LUA_REGISTRYINDEX, TITAN_CALLABLE_OWNERS);
        }
        else lua_remove(L, -2);
    }
    if (!lua_istable(L, -1))
        luaL_error(L, "invalid Titan callable registry");
}

/* The guard's metatable doubles as the native -> immutable row index.
** Acquire every pointer from the statically selected image, not the value
** passed to indirect dispatch. Guard UV0 owns the long registry key; UV1
** keeps the initializing thread alive only until its close boundary. */
static void titan_activate(lua_State *L, const TitanTransferModule *manifest,
                           TitanModuleSymbols resolver, const TitanReflectionModule *reflection,
                           const TitanCodecModule *codecs) {
    luaL_checkstack(L, LUA_MINSTACK + 8, "registering Titan callables");
    TitanActivation *activation = lua_newuserdatauv(L, sizeof(*activation), 2);
    activation->resolver = resolver;
    activation->manifest = manifest;
    activation->reflection = reflection;
    activation->codecs = codecs;
    activation->reflection_checked = 0;
    lua_pushfstring(L, "Titan module %s", manifest->name);
    lua_setiuservalue(L, -2, 1);
    lua_pushthread(L);
    lua_setiuservalue(L, -2, 2);
    lua_createtable(L, 0, (int)manifest->entry_count + 1);
    lua_pushcfunction(L, titan_activation_close);
    lua_setfield(L, -2, "__close");
    for (unsigned i = 0; i < manifest->entry_count; ++i) {
        const TitanTransferEntry *entry = &manifest->entries[i];
        if (!entry->native || !entry->strict || !entry->project || !entry->restore ||
            !entry->callable_key || !entry->callable_key->data || !entry->callable_key->len ||
            entry->capture_count > MAXUPVAL - 5 ||
            (!entry->coercive && entry->capture_count != 1) ||
            lua_rawgetp(L, -1, entry->native) != LUA_TNIL)
            luaL_error(L, "invalid or duplicate Titan callable in '%s'", manifest->name);
        lua_pop(L, 1);
        lua_pushconstlightuserdata(L, entry);
        lua_rawsetp(L, -2, entry->native);
    }
    lua_setmetatable(L, -2);
    /* Only rotate before marking the slot. The module stays on top, so
    ** generated relative references and subsequent imports are unchanged. */
    lua_insert(L, -2);
    activation->level = savestack(L, L->top.p - 2);
    lua_toclose(L, -2);
    titan_push_callable_owners(L);
    lua_pushvalue(L, -2);  /* module */
    lua_pushvalue(L, -4);  /* guard */
    lua_rawset(L, -3);
    lua_pop(L, 1);
}

static Udata *titan_activation(lua_State *L, Udata *module) {
    Table *registry = hvalue(&G(L)->l_registry);
    TValue key, owners, value;
    setpvalue(&key, TITAN_CALLABLE_OWNERS);
    if (!module || module->len < sizeof(TitanModuleData) ||
        tagisempty(luaH_get(registry, &key, &owners)) || !ttistable(&owners))
        return NULL;
    setuvalue(L, &key, module);
    if (tagisempty(luaH_get(hvalue(&owners), &key, &value)) || !ttisfulluserdata(&value))
        return NULL;
    Udata *guard = uvalue(&value);
    if (guard->len != sizeof(TitanActivation) || guard->nuvalue != 2 ||
        !guard->metatable || !ttisstring(&guard->uv[0].uv))
        luaL_error(L, "invalid Titan callable activation");
    const TitanActivation *activation = (const TitanActivation *)getudatamem(guard);
    const TitanModuleData *data = (const TitanModuleData *)getudatamem(module);
    if (activation->resolver != data->symbols)
        luaL_error(L, "wrong Titan callable resolver");
    return guard;
}

static void titan_activation_end(lua_State *L, Udata *guard) {
    if (guard) {
        lua_assert(L->tbclist.p == L->top.p - 1 && uvalue(s2v(L->top.p - 1)) == guard);
        lua_closeslot(L, -1);
        lua_pop(L, 1);
    }
}

Udata *titan_runtime_begin(lua_State *L, const TitanRuntimeModule *view,
        TitanModuleSymbols resolver, size_t payload_size, int nuv, int *fresh) {
    if (titan_path_push_canonical_module(L, view->name, strlen(view->name))) {
        Udata *state = uvalue(s2v(L->top.p - 1));
        lua_pop(L, 1);
        *fresh = 0;
        return state;
    }
    lua_assert(payload_size >= sizeof(TitanModuleData) && resolver != NULL);
    lua_assert(nuv >= 0 && nuv <= USHRT_MAX);
    TitanModuleData *data = lua_newuserdatauv(L, payload_size, nuv);
    memset(data, 0, payload_size);
    data->symbols = resolver;
    const TitanTransferModule *manifest = view->transfer;
    if (manifest == NULL || manifest->name == NULL ||
        strcmp(view->name, manifest->name) || manifest->entry_count >= INT_MAX ||
        (manifest->entry_count && manifest->entries == NULL) ||
        resolver(TITAN_TRANSFER_MANIFEST_SYMBOL) != manifest)
        luaL_error(L, "invalid Titan transfer manifest for '%s'", view->name);
    const TitanReflectionModule *reflection = resolver(TITAN_REFLECTION_SYMBOL);
    if (reflection && reflection->transfer != manifest)
        luaL_error(L, "invalid Titan reflection owner for '%s'", view->name);
    const TitanCodecModule *codecs = resolver(TITAN_CODECS_SYMBOL);
    if (codecs && (!reflection || codecs->arena != reflection ||
        codecs->count != reflection->nominal_count || codecs->count > (size_t)nuv ||
        (codecs->count && (!codecs->entries || !reflection->nominals))))
        luaL_error(L, "invalid Titan codec inventory for '%s'", view->name);
    if (manifest->entry_count || reflection)
        titan_activate(L, manifest, resolver, reflection, codecs);
    *fresh = 1;
    return uvalue(s2v(L->top.p - 1));
}

/* One immutable member map serves both operations. A variable with a custom
** boxing/write plan uses a generated lua_CFunction; raw slots are never
** assigned directly from an unchecked Lua value. */
static int titan_runtime_access(lua_State *L) {
    const char *name = lua_tostring(L, lua_upvalueindex(1));
    int write = lua_gettop(L) == 3;
    lua_pushvalue(L, 2);
    lua_rawget(L, lua_upvalueindex(2));
    const TitanRuntimeMember *member = lua_touserdata(L, -1);
    lua_pop(L, 1);
    if (member == NULL)
        return luaL_error(L, "member '%s' does not exist in Titan module '%s'",
                          lua_tostring(L, 2), name);
    if (write && (member->kind != TITAN_RUNTIME_VARIABLE ||
                  (member->flags & TITAN_RUNTIME_CONST) || member->native == NULL))
        return luaL_error(L, "cannot assign to '%s' in Titan module '%s'", member->name, name);
    if (member->kind == TITAN_RUNTIME_VARIABLE && member->native != NULL)
        return titan_cast_func(lua_CFunction, member->native)(L);
    lua_getiuservalue(L, 1, (int)member->slot + 1);
    return 1;
}

/* An Interface has no Lua value. A union publishes its statics exactly once:
** a closed-coverage proof shares its public name, never its mutable slot. */
static void titan_member_slot(lua_State *L, const char *module,
                              const TitanRuntimeMember *member, const Udata *state) {
    int invalid;
    switch (member->kind) {
    case TITAN_RUNTIME_INTERFACE:
    case TITAN_RUNTIME_CLOSED_COUNT:
        invalid = member->slot != TITAN_RUNTIME_NO_SLOT;
        break;
    case TITAN_RUNTIME_VARIABLE:
    case TITAN_RUNTIME_FUNCTION:
    case TITAN_RUNTIME_UNION:
        invalid = member->slot >= state->nuvalue;
        break;
    default:
        invalid = member->slot != TITAN_RUNTIME_NO_SLOT && member->slot >= state->nuvalue;
        break;
    }
    if (invalid)
        luaL_error(L, "Titan module '%s' has invalid slot for '%s'", module, member->name);
}

static void titan_runtime_metatable(lua_State *L, const TitanRuntimeModule *view,
                                    Udata *module) {
    int map = 0;
    for (size_t i = 0; i < view->member_count; i++) {
        const TitanRuntimeMember *member = &view->members[i];
        titan_member_slot(L, view->name, member, module);
        if (member->slot == TITAN_RUNTIME_NO_SLOT || member->kind == TITAN_RUNTIME_RAW ||
            strchr(member->name, '.') != NULL) continue;
        if (!map) {
            luaL_checkstack(L, 5, "installing a Titan module metatable");
            lua_newtable(L);
            map = lua_gettop(L);
        }
        lua_pushconstlightuserdata(L, member);
        lua_setfield(L, map, member->name);
    }
    if (!map) return;
    lua_createtable(L, 0, 3);
    lua_pushfstring(L, "Titan module %s", view->name);
    lua_setfield(L, -2, "__metatable");
    lua_pushstring(L, view->name);
    lua_pushvalue(L, map);
    lua_pushcclosure(L, titan_runtime_access, 2);
    lua_pushvalue(L, -1);
    lua_setfield(L, -3, "__index");
    lua_setfield(L, -2, "__newindex");
    lua_setmetatable(L, map - 1);
    lua_pop(L, 1);
}

/* A raw Table key in the private activation index is distinct from the
** lightuserdata native addresses used by the closure roster. Index even the
** ineligible rows, so a fabricated nominal metatable is not a clean miss. */
static const TitanTransferCodec *titan_codec_row(lua_State *L,
        const TitanCodecModule *table, size_t index) {
    const TitanTransferCodec *codec = table->entries[index];
    if (!codec) return NULL;
    const TitanReflectionModule *arena = table->arena;
    const TitanReflectNominal *nominal = &arena->nominals[index];
    int is_union = nominal->brand == TITAN_UNION;
    if ((!is_union && nominal->brand != TITAN_RECORD) ||
        !(nominal->flags & TITAN_REFLECT_PUBLIC) ||
        (is_union ? nominal->variants.count : nominal->fields.count) != nominal->declared_count ||
        nominal->name >= arena->string_count || !arena->strings ||
        !codec->name || codec->is_union != is_union || !codec->encode || !codec->decode)
        luaL_error(L, "invalid Titan generated codec");
    const TitanStringConst *name = &arena->strings[nominal->name];
    if (!name->len || !name->data || strlen(codec->name) != name->len ||
        memcmp(codec->name, name->data, name->len))
        luaL_error(L, "wrong Titan generated codec name");
    return codec;
}

static lua_Integer titan_metatable_brand(Table *mt);

static void titan_index_codecs(lua_State *L, Udata *module, Udata *guard) {
    const TitanActivation *activation = (const TitanActivation *)getudatamem(guard);
    const TitanCodecModule *table = activation->codecs;
    if (!table) return;
    luaL_checkstack(L, 3, "indexing Titan generated codecs");
    TValue index;
    sethvalue(L, &index, guard->metatable);
    lua_pushtvalue(L, index);
    for (size_t i = 0; i < table->count; ++i) {
        const TitanReflectNominal *nominal = &table->arena->nominals[i];
        titan_codec_row(L, table, i);
        if (nominal->mt_slot >= module->nuvalue ||
            !ttistable(&module->uv[nominal->mt_slot].uv))
            luaL_error(L, "invalid Titan codec metatable");
        TValue key = module->uv[nominal->mt_slot].uv;
        if (titan_codec_module(hvalue(&key)) != module ||
            titan_metatable_brand(hvalue(&key)) != nominal->brand)
            luaL_error(L, "wrong Titan codec owner");
        lua_pushtvalue(L, key);
        if (lua_rawget(L, -2) != LUA_TNIL)
            luaL_error(L, "duplicate Titan codec metatable");
        lua_pop(L, 1);
        lua_pushtvalue(L, key);
        lua_pushinteger(L, (lua_Integer)i);
        lua_rawset(L, -3);
    }
    lua_pop(L, 1);
}

/* Resolve a module's canonical luaopen_* entry from its symbol resolver so
** dynamically loaded providers publish native preload descriptors on init,
** matching statically linked launchers for independent Lua states. */
static lua_CFunction titan_runtime_opener(lua_State *L, const char *name,
                                          size_t length,
                                          TitanModuleSymbols resolver) {
    char fixed[256];
    if (length <= sizeof(fixed) - sizeof("luaopen_")) {
        memcpy(fixed, "luaopen_", sizeof("luaopen_") - 1);
        for (size_t i = 0; i < length; ++i) {
            char c = name[i];
            fixed[sizeof("luaopen_") - 1 + i] = (c == '.' || c == '-') ? '_' : c;
        }
        fixed[sizeof("luaopen_") - 1 + length] = '\0';
        return titan_cast_func(lua_CFunction, resolver(fixed));
    }
    luaL_checkstack(L, 2, "resolving a Titan module opener");
    luaL_Buffer buf;
    luaL_buffinit(L, &buf);
    luaL_addlstring(&buf, "luaopen_", sizeof("luaopen_") - 1);
    for (size_t i = 0; i < length; ++i) {
        char c = name[i];
        luaL_addchar(&buf, (c == '.' || c == '-') ? '_' : c);
    }
    luaL_pushresult(&buf);
    const char *symbol = lua_tostring(L, -1);
    lua_CFunction opener = titan_cast_func(lua_CFunction, resolver(symbol));
    lua_pop(L, 1);
    return opener;
}

Udata *titan_runtime_publish(lua_State *L, const TitanRuntimeModule *view,
                             Udata *module) {
    lua_assert(ttisfulluserdata(s2v(L->top.p - 1)) &&
               uvalue(s2v(L->top.p - 1)) == module);
    Udata *guard = titan_activation(L, module);
    if (guard) titan_index_codecs(L, module, guard);
    titan_runtime_metatable(L, view, module);
    /* A dependency may have initialized this logical module in the meantime.
    ** Form the key before checking so publication cannot call another init. */
    luaL_checkstack(L, 4, "publishing a Titan module");
    lua_pushfstring(L, "Titan module %s metatable", view->name);
    lua_pushfstring(L, "Titan module %s", view->name);
    lua_pushvalue(L, -1);
    int kind = lua_rawget(L, LUA_REGISTRYINDEX);
    if (kind == LUA_TNIL) {
        lua_pop(L, 1);
        if (lua_getmetatable(L, -3)) {
            lua_pushvalue(L, -3);
            lua_insert(L, -2);
            lua_rawset(L, LUA_REGISTRYINDEX);
        }
        lua_remove(L, -2);
        lua_insert(L, -2);
        lua_rawset(L, LUA_REGISTRYINDEX);
        titan_activation_end(L, guard);
        const TitanModuleData *data = (const TitanModuleData *)getudatamem(module);
        if (data->symbols != NULL) {
            size_t name_len = strlen(view->name);
            lua_CFunction opener =
                titan_runtime_opener(L, view->name, name_len, data->symbols);
            if (opener != NULL)
                titan_module_preload(L, view->name, name_len, opener, data->symbols);
        }
        return module;
    }
    if (kind != LUA_TUSERDATA)
        luaL_error(L, "Titan canonical module '%s' has invalid module state", view->name);
    Udata *canonical = uvalue(s2v(L->top.p - 1));
    lua_pop(L, 4);
    titan_activation_end(L, guard);
    return canonical;
}

/* A file search can find a different logical name with the same mangling.
** Explicit package.preload aliases and internal calls are not file loads. */
int titan_runtime_open(lua_State *L, const TitanRuntimeModule *module,
                       lua_CFunction opener) {
    if (lua_type(L, 2) == LUA_TSTRING && lua_type(L, 1) == LUA_TSTRING) {
        size_t length;
        const char *loader = lua_tolstring(L, 2, &length);
        if (length != sizeof(":preload:") - 1 || memcmp(loader, ":preload:", length) != 0) {
            const char *requested = lua_tolstring(L, 1, &length);
            if (length != strlen(module->name) || memcmp(requested, module->name, length) != 0)
                return luaL_error(L, "module name mismatch: requested '%s', provider defines '%s'",
                                  requested, module->name);
        }
    }
    titan_backtrace_on_open(L, titan_cast_func(const void *, opener));
    Udata *state = module->init(L);
    setuvalue(L, s2v(L->top.p), state);
    L->top.p++;
    return 1;
}

static int titan_member_order(const char *name, uint32_t kind,
                              const TitanRuntimeMember *member) {
    int order = strcmp(name, member->name);
    if (order != 0) return order;
    return (kind > member->kind) - (kind < member->kind);
}

static const TitanRuntimeMember *titan_runtime_find(
        const TitanRuntimeModule *module, const TitanRuntimeRequirement *want) {
    size_t first = 0, end = module->member_count;
    while (first < end) {
        size_t middle = first + (end - first) / 2;
        const TitanRuntimeMember *member = &module->members[middle];
        int order = titan_member_order(want->name, want->kind, member);
        if (order == 0) return member;
        if (order < 0) end = middle;
        else first = middle + 1;
    }
    return NULL;
}

static const TitanRuntimeModule *titan_runtime_check(lua_State *L,
        TitanModuleProvider provider, const TitanRuntimeImport *edge) {
    typedef const TitanRuntimeModule *(*Query)(void);
    const char *name = edge->name;
    titan_check_module_abi(L, provider, edge->abi_symbol, name);
    Query query = titan_cast_func(Query,
        titan_module_symbol(L, provider, edge->runtime_symbol));
    const TitanRuntimeModule *module = query();
    if (module == NULL || strcmp(module->name, name) != 0 ||
        module->abi_key.len != 32 || !titan_runtime_key_equal(&module->abi_key, &edge->abi_key) ||
        module->init == NULL || module->transfer == NULL ||
        strcmp(module->transfer->name, name) != 0)
        luaL_error(L, "Titan module '%s' has an incompatible runtime descriptor", name);
    if (edge->direct != NULL && edge->direct != module)
        luaL_error(L, "source import '%s' found canonical module state from a different physical provider", name);
    for (size_t i = 1; i < module->member_count; i++) {
        const TitanRuntimeMember *member = &module->members[i];
        if (titan_member_order(member->name, member->kind, member - 1) <= 0)
            luaL_error(L, "Titan module '%s' has an unordered or duplicate member '%s'",
                       name, member->name);
    }
    for (size_t i = 0; i < edge->requirement_count; i++) {
        const TitanRuntimeRequirement *want = &edge->requirements[i];
        const TitanRuntimeMember *have = titan_runtime_find(module, want);
        if (have == NULL || !titan_runtime_key_equal(&have->key, &want->key) ||
            ((have->flags ^ want->flags) & TITAN_RUNTIME_CONST) != 0 ||
            (want->flags & TITAN_RUNTIME_LITERAL & ~have->flags) != 0 ||
            (want->kind == TITAN_RUNTIME_FUNCTION && have->callable_key == NULL) ||
            ((want->kind == TITAN_RUNTIME_FUNCTION || want->kind == TITAN_RUNTIME_RAW)
             && have->native == NULL))
            luaL_error(L, "Titan module '%s' has incompatible member '%s'", name, want->name);
    }
    return module;
}

/* The resolver is elected afresh for every edge, including after init: an
** earlier dependency can install another canonical instance in this state. */
Udata *titan_runtime_import_at(lua_State *L, const TitanRuntimeImport *edge,
                               const void *caller_addr,
                               const TitanRuntimeMember **bindings) {
    TitanModuleProvider provider = titan_module_provider_at(
        L, edge->name, edge->file, edge->abi_symbol, caller_addr);
    const TitanRuntimeModule *module = titan_runtime_check(L, provider, edge);
    Udata *result = module->init(L);
    if (!titan_path_push_canonical_module(L, edge->name, strlen(edge->name)))
        luaL_error(L, "Titan module '%s' did not publish its state", edge->name);
    Udata *state = uvalue(s2v(L->top.p - 1));
    if (state != result || state->len < sizeof(TitanModuleData))
        luaL_error(L, "Titan module '%s' returned noncanonical state", edge->name);
    const TitanModuleData *data = (const TitanModuleData *)getudatamem(state);
    if (data->symbols == NULL)
        luaL_error(L, "Titan module '%s' has no runtime resolver", edge->name);
    if (data->symbols != provider.symbols) {
        TitanModuleProvider selected = { NULL, data->symbols };
        module = titan_runtime_check(L, selected, edge);
    }
    for (size_t i = 0; i < edge->requirement_count; i++) {
        const TitanRuntimeRequirement *want = &edge->requirements[i];
        const TitanRuntimeMember *have = titan_runtime_find(module, want);
        titan_member_slot(L, edge->name, have, state);
        if (want->raw_binding != NULL) {
            void *bound = __atomic_load_n(want->raw_binding, __ATOMIC_ACQUIRE);
            if (bound != NULL && bound != have->native)
                luaL_error(L, "foreign function '%s.%s' has a different native binding",
                           edge->name, want->name);
        }
    }
    for (size_t i = 0; i < edge->requirement_count; i++) {
        const TitanRuntimeRequirement *want = &edge->requirements[i];
        if (want->raw_binding != NULL) {
            const TitanRuntimeMember *have = titan_runtime_find(module, want);
            void *expected = NULL;
            if (!__atomic_compare_exchange_n(want->raw_binding, &expected,
                    have->native, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE) &&
                expected != have->native)
                luaL_error(L, "foreign function '%s.%s' has a different native binding",
                           edge->name, want->name);
        }
    }
    for (size_t i = 0; i < edge->requirement_count; i++)
        bindings[i] = titan_runtime_find(module, &edge->requirements[i]);
    lua_pop(L, 1);
    return state;
}

Udata *titan_runtime_import(lua_State *L, const TitanRuntimeImport *edge,
                            const TitanRuntimeMember **bindings) {
    return titan_runtime_import_at(L, edge, (const void *)edge, bindings);
}

void titan_map_lookup(lua_State *L, Table *table, ptrdiff_t key_slot) {
    StkId slot = restorestack(L, key_slot);
    TValue *key = s2v(slot);
    lu_byte tag = luaH_get(table, key, key);
    if (!tagisempty(tag)) return;
    if (checknoTM(table->metatable, TM_INDEX)) {
        setnilvalue(key);
    } else {
        TValue owner;
        sethvalue(L, &owner, table);
        luaV_finishget(L, &owner, key, slot, tag);
    }
}

void titan_gc_poll(lua_State *L) {
    luaC_checkGC(L);
}
#endif

/* Returns nonzero (and clears the pin) if the trace slot is pinned, i.e. a
** pending re-raise asked errorhandler to KEEP the existing TITAN_BACKTRACE_KEY
** slot rather than regenerate it. A fresh (unpinned) error regenerates. */
static int titan_trace_pinned(lua_State *L) {
  lua_pushliteral(L, TITAN_TRACE_PINNED);
  lua_rawget(L, LUA_REGISTRYINDEX);
  int pinned = lua_toboolean(L, -1);
  lua_pop(L, 1);
  if (pinned) {
    /* clear the pin: it is one-shot, consumed by this capture */
    lua_pushliteral(L, TITAN_TRACE_PINNED);
    lua_pushnil(L);
    lua_rawset(L, LUA_REGISTRYINDEX);
  }
  return pinned;
}

#if !defined(TITAN_HAVE_LIBBACKTRACE) && !defined(TITAN_TARGET_BROWSER)
/* The native stack at a raise, innermost frame first. */
typedef struct titan_native_frames {
  void *pc[255];
  int count;
#if !defined(_WIN32)
  char **symbols;  /* freed by errorhandler, even if the capture raises */
#endif
} titan_native_frames;
#endif

/* Everything the error handler allocates in Lua. */
static void titan_capture_error(lua_State *L, void *ud) {
  int top = lua_gettop(L);
  luaL_Buffer buf;
  /* luaG_errormsg makes this replacement too, but only after the handler
  ** returns, when an emergency collection could run again. */
  if (lua_isnil(L, top)) {
    lua_pushliteral(L, "<no error object>");
    lua_replace(L, top);
  }
  /* Pin discipline (A.5): a pinned slot belongs to a pending re-raise and must
  ** be preserved verbatim; only an unpinned (fresh) error regenerates it. This
  ** replaces the old always-overwrite (last-write-wins) behavior. */
  if (titan_trace_pinned(L)) return;
  /* Regenerate the raw traceback slot. luaL_Buffer lives on the stack from
  ** luaL_buffinit on and must stay at the top while in use, so push everything
  ** else first. */
#if !defined(TITAN_HAVE_LIBBACKTRACE) && !defined(TITAN_TARGET_BROWSER)
  /* Root the Lua trace below the buffer: adding a long trace can grow its
  ** UBox, whose stack slot must remain the topmost value during appends. */
  luaL_traceback(L, L, NULL, 1);
  const char *lua_trace = lua_tostring(L, -1);
#endif
  lua_pushliteral(L, TITAN_BACKTRACE_KEY);
  luaL_buffinit(L, &buf);
  /* ONE intermingled, innermost->outer trace: the CallInfo chain
  ** supplies every Lua frame, the trace backend supplies the Titan native
  ** frames spliced at the entry-wrapper boundaries. No separate "C traceback:"
  ** section, no collapsed [Lua] marker. */
#if defined(TITAN_TARGET_BROWSER)
  titan_push_unified_trace(L, &buf, *(const int *)ud);
#elif defined(TITAN_HAVE_LIBBACKTRACE)
  (void)ud;
  titan_push_unified_trace(L, &buf);
#else
  /* Fallback (no libbacktrace, e.g. musl/Alpine): store raw Lua traceback lines
  ** plus raw execinfo C frames. Without libbacktrace we cannot splice Titan
  ** frames into the Lua trace. */
  {
    titan_native_frames *native = (titan_native_frames *)ud;
    int wrote_any = 0;
    titan_add_raw_lua_trace(&buf, &wrote_any, lua_trace);
#if defined(_WIN32)
    /* Without libbacktrace, preserve Lua frames and report native addresses. */
    for (int i = 0; i < native->count; i++) {
      char frame[64];
      snprintf(frame, sizeof(frame), "[native address %p]", native->pc[i]);
      titan_bt_addframe(&buf, &wrote_any, frame);
    }
#else
    native->symbols = backtrace_symbols(native->pc, native->count);
    for (int i = 0; native->symbols != NULL && i < native->count; i++) {
      titan_bt_addframe(&buf, &wrote_any, native->symbols[i]);
    }
#endif
  }
#endif
  luaL_pushresult(&buf);
  lua_rawset(L, LUA_REGISTRYINDEX);
}

/* GCSTPGC stops ordinary collections and gcstopem emergency ones. Restore both
** whether the body returns or raises. */
int titan_uncollected(lua_State *L, titan_protected_body body, void *env) {
  global_State *g = G(L);
  CallInfo *ci = L->ci;
  lu_byte allowhook = L->allowhook;
  ptrdiff_t errfunc = L->errfunc;
  lu_byte gcstp = g->gcstp, gcstopem = g->gcstopem;
  TStatus status;
  g->gcstp = cast_byte(gcstp | GCSTPGC);
  g->gcstopem = 1;
  status = luaD_rawrunprotected(L, body, env);
  g->gcstp = gcstp;
  g->gcstopem = gcstopem;
  L->ci = ci;
  L->allowhook = allowhook;
  L->errfunc = errfunc;
  return status;
}

/* Implementation notes: doc/implementation/error-handling.md#runtime-trace-model */
int errorhandler(lua_State *L) {
  int top = lua_gettop(L);
  int status;
#ifdef TITAN_TARGET_BROWSER
  /* Independent states share the capture storage, but a nested attempt owns
  ** none of it. */
  int nested = titan_browser_trace_in_use;
  int capture_status = nested ? 2 : 0;
  titan_browser_trace_in_use = 1;
  status = titan_uncollected(L, titan_capture_error, &capture_status);
  titan_browser_trace_in_use = nested;
#elif defined(TITAN_HAVE_LIBBACKTRACE)
  status = titan_uncollected(L, titan_capture_error, NULL);
#else
  /* Walk the stack here: from titan_capture_error, the trace would start with
  ** the frames that protect it. This takes no Lua memory. */
  titan_native_frames native;
#if defined(_WIN32)
  native.count = CaptureStackBackTrace(0, sizeof(native.pc) / sizeof(void *), native.pc, NULL);
#else
  native.count = backtrace(native.pc, sizeof(native.pc) / sizeof(void *));
  native.symbols = NULL;
#endif
  status = titan_uncollected(L, titan_capture_error, &native);
#if !defined(_WIN32)
  free(native.symbols);
#endif
#endif
  if (status != LUA_OK) luaD_throw(L, (TStatus)status);
  lua_settop(L, top);  /* error obj stays on top */
  return 1;
}

/* Keep the only returns-twice call in this live runtime frame. A body can
** grow the Lua stack, so no saved value here points into it. As in
** luaD_rawrunprotected, only the volatile jump status changes on a throw. */
int titan_protect(lua_State *L, titan_protected_body body, void *env,
                  int cleanup) {
  lua_longjmp *previous = L->errorJmp;
  l_uint32 calls = L->nCcalls;
  CallInfo *ci = L->ci;
  lu_byte allowhook = L->allowhook;
  ptrdiff_t errfunc = L->errfunc;
  lua_longjmp lj;
  /* Calling the error handler takes a CallInfo. Allocating it at the raise could
  ** run an emergency collection before the handler can stop the collector, so
  ** have one ready; a collection always keeps the first spare. */
  if (L->ci->next == NULL) (void)luaE_extendCI(L, 0);
  lj.previous = previous;
  lj.status = cleanup ? TITAN_STATUS_FINALLY : LUA_OK;
  L->errorJmp = &lj;
  if (TITAN_SETJMP(lj.b) == 0) {
    body(L, env);
    L->errorJmp = previous;
    L->nCcalls = calls;
    return LUA_OK;
  }
  L->errorJmp = previous;
  L->nCcalls = calls;
  L->ci = ci;
  L->allowhook = allowhook;
  L->errfunc = errfunc;
  return lj.status;
}

typedef struct {
  ptrdiff_t level;
  TStatus status;
} TitanProtectedClose;

static void titan_protect_close_body(lua_State *L, void *env) {
  TitanProtectedClose *close = env;
  close->status = luaD_closeprotected(L, close->level, close->status);
}

int titan_protect_close(lua_State *L, ptrdiff_t level, int status, int cleanup) {
  ptrdiff_t errfunc = L->errfunc;
  TitanProtectedClose close = {level, (TStatus)status};
  /* Lua catches closer errors itself, but its unmarked jump records are
  ** skipped by the abandonment walker. Give pending cleanup a fresh landing
  ** for the entire interval in which a closer can suspend. */
  if (cleanup) {
    int result = titan_protect(L, titan_protect_close_body, &close, 1);
    if (result != LUA_OK) return result;
  } else {
    titan_protect_close_body(L, &close);
  }
  L->errfunc = errfunc;
  return close.status;
}

void titan_protect_snapshot(lua_State *L, ptrdiff_t level, int status,
    ptrdiff_t error_slot, ptrdiff_t trace_slot, TString *trace_key,
    TString *pin_key, TString *empty_trace) {
  Table *registry = hvalue(&G(L)->l_registry);
  TValue nil = {0};
  if (status != TITAN_STATUS_UNWIND) {
    TValue trace;
    luaD_seterrorobj(L, (TStatus)status, restorestack(L, level));
    setobjs2s(L, restorestack(L, error_slot), L->top.p - 1);
    L->top.p = restorestack(L, level);
    lu_byte tag = luaH_getstr(registry, trace_key, &trace);
    if (tagisempty(tag) || !ttisstring(&trace))
      setsvalue(L, &trace, empty_trace);
    setobj2s(L, restorestack(L, trace_slot), &trace);
  }
  /* A nil store either updates an existing slot or has nothing to do.
  ** In particular, don't intern strings or insert absent keys after OOM. */
  setnilvalue(&nil);
  (void)luaH_psetstr(registry, trace_key, &nil);
  (void)luaH_psetstr(registry, pin_key, &nil);
}

/*
** ===========================================================================
** Abandoned-coroutine unwinding
** ===========================================================================
*/

/* Implementation notes: doc/implementation/coroutines.md#unwinding-an-abandoned-coroutine */

#if defined(__has_feature)
#if __has_feature(address_sanitizer)
#define TITAN_UNWIND_ASAN 1
#endif
#endif
#if defined(__SANITIZE_ADDRESS__) && !defined(TITAN_UNWIND_ASAN)
#define TITAN_UNWIND_ASAN 1
#endif
#if defined(TITAN_UNWIND_ASAN)
#include <sanitizer/asan_interface.h>
#endif

static void titan_unwind_abort(const char *why) {
  fprintf(stderr, "titan: abandoned coroutine unwind: %s\n", why);
  fflush(stderr);
  abort();
}

/* Integer key of an automatic object's real native-stack location. GCC's ASan
** may place frames that call setjmp (and their lua_longjmp) on the
** use-after-return fake stack; map such an address to the real-stack frame
** it stands for. The current fake stack is the running coroutine's, because
** minicoro saves and restores it per fiber. */
static uintptr_t titan_unwind_key(const void *address) {
#if defined(TITAN_UNWIND_ASAN)
  void *real = __asan_addr_is_in_fake_stack(__asan_get_current_fake_stack(),
                                            (void *)address, NULL, NULL);
  if (real != NULL) return (uintptr_t)real;
#endif
  return (uintptr_t)address;
}

static void titan_unwind_clear_registry_string(lua_State *L, const char *key) {
  TValue nil = {0};
  setnilvalue(&nil);
  /* Storing nil into an existing slot never allocates; an absent key has
  ** nothing to clear. */
  (void)luaH_psetstr(hvalue(&G(L)->l_registry), luaS_new(L, key), &nil);
}

static void titan_unwind_warn(lua_State *L, void *ud) {
  (void)ud;
  luaE_warnerror(L, "coroutine cleanup");
  /* A reported error is handled: keep a later titan.backtrace() from seeing
  ** its trace, as a catch recovery does. */
  titan_unwind_clear_registry_string(L, TITAN_BACKTRACE_KEY);
  titan_unwind_clear_registry_string(L, TITAN_TRACE_PINNED);
}

static void titan_unwind_clear_trace_aux(lua_State *L, void *ud) {
  (void)ud;
  titan_unwind_clear_registry_string(L, TITAN_BACKTRACE_KEY);
  titan_unwind_clear_registry_string(L, TITAN_TRACE_PINNED);
}

/* An unwind dropped an error whose trace the error handler had stored: clear
** the trace and its pin, as a catch recovery does. luaS_new can allocate on a
** string-cache miss, so the clears run protected; a failure leaves them. */
void titan_unwind_clear_trace(lua_State *L) {
  CallInfo *ci = L->ci;
  lu_byte allowhook = L->allowhook;
  ptrdiff_t errfunc = L->errfunc;
  ptrdiff_t top = savestack(L, L->top.p);
  (void)luaD_rawrunprotected(L, titan_unwind_clear_trace_aux, NULL);
  L->ci = ci;
  L->allowhook = allowhook;
  L->errfunc = errfunc;
  L->top.p = restorestack(L, top);
}

/* Report one cleanup error as a Lua warning and drop it. The error object is
** materialized above the current top; the reporting-time top is restored, so
** the open upvalues and pending to-be-closed slots of a failed __close stay
** below it. A failure while reporting is ignored; the reporter restores `ci`,
** `allowhook` and `errfunc` on every path. */
void titan_unwind_report(lua_State *L, TStatus status) {
  ptrdiff_t top = savestack(L, L->top.p);
  CallInfo *ci = L->ci;
  lu_byte allowhook = L->allowhook;
  ptrdiff_t errfunc = L->errfunc;
  luaD_seterrorobj(L, status, L->top.p);
  (void)luaD_rawrunprotected(L, titan_unwind_warn, NULL);
  L->ci = ci;
  L->allowhook = allowhook;
  L->errfunc = errfunc;
  L->top.p = restorestack(L, top);
}

static void titan_unwind_close_aux(lua_State *L, void *ud) {
  ptrdiff_t level = *(ptrdiff_t *)ud;
  luaF_close(L, restorestack(L, level), LUA_OK, 0);
}

/* luaD_closeprotected's loop with the unwind policy: every retry keeps
** LUA_OK, so each __close receives no error value, and each error is reported
** before the retry. luaF_close pops an entry before calling it, so the loop
** always progresses. `top` drops to `level` only once everything is closed.
** A failed __close may have jumped over a Titan Lua-entry wrapper that had
** installed its own message handler, so `errfunc` is restored after every
** failure, as luaD_pcall does, and holds its entry value on return. */
void titan_unwind_close(lua_State *L, ptrdiff_t level) {
  CallInfo *ci = L->ci;
  lu_byte allowhook = L->allowhook;
  ptrdiff_t errfunc = L->errfunc;
  for (;;) {
    TStatus status = luaD_rawrunprotected(L, titan_unwind_close_aux, &level);
    if (status == LUA_OK) break;
    L->errfunc = errfunc;
    titan_unwind_report(L, status);
    L->ci = ci;
    L->allowhook = allowhook;
  }
  L->errfunc = errfunc;
  L->top.p = restorestack(L, level);
}

l_noret titan_unwind_guard_failed(lua_State *L, lua_longjmp *guard,
                               l_uint32 oldnC, CallInfo *oldci, lu_byte oldah,
                               ptrdiff_t olderrfunc, ptrdiff_t level) {
  TStatus status = guard->status;
  L->errorJmp = guard->previous;
  L->nCcalls = oldnC;
  L->ci = oldci;
  L->allowhook = oldah;
  L->errfunc = olderrfunc;
  titan_unwind_report(L, status);
  titan_unwind_close(L, level);
  titan_unwind(L);
}

/* Close an exhausted Lua coroutine as dead, after all of its Titan cleanup and
** before any of its resumer's. Mirrors lstate.c resetCI (static there), then
** closes every remaining to-be-closed variable with the unwind policy. */
static void titan_unwind_close_thread(lua_State *L, lua_State *resumer) {
  CallInfo *ci;
  L->errorJmp = NULL;
  L->nCcalls = getCcalls(resumer);
  ci = L->ci = &L->base_ci;
  ci->func.p = L->stack.p;
  setnilvalue2s(ci->func.p);
  ci->top.p = ci->func.p + 1 + LUA_MINSTACK;
  ci->u.c.k = NULL;
  ci->callstatus = CIST_C;
  L->status = LUA_OK;
  L->errfunc = 0;
  titan_unwind_close(L, savestack(L, L->stack.p + 1));
  L->top.p = L->stack.p + 1;
  luaD_shrinkstack(L);
  L->nCcalls = 0;
}

/* The thread `L` holds no landing point: it is a Lua coroutine resumed on the
** coroutine stack being unwound. Find its resumer, close it, and return the
** resumer. Every compared address is an integer real-stack key. */
static lua_State *titan_unwind_cross(lua_State *L, lua_longjmp *outermost) {
  global_State *g = G(L);
  const titan_unwind_floor *floor = NULL;
  lua_State *resumer = NULL;
  uintptr_t position, best = 0;
  GCObject *o;
  if (outermost == NULL)
    titan_unwind_abort("an exhausted Lua thread has no protected boundary");
  position = titan_unwind_key(outermost);
  /* The armed floor whose recorded stack contains the position owns it. The
  ** main thread is linked into allgc, like every other thread. */
  for (o = g->allgc; o != NULL && floor == NULL; o = o->next) {
    lua_State *th;
    lua_longjmp *last;
    if (o->tt != LUA_VTHREAD) continue;
    th = gco2th(o);
    last = th->errorJmp;
    if (last == NULL) continue;
    while (last->previous != NULL) last = last->previous;
    if (last->status == TITAN_STATUS_FLOOR) {
      const titan_unwind_floor *candidate = (const titan_unwind_floor *)last;
      if (candidate->stack_low <= position && position < candidate->stack_high)
        floor = candidate;
    }
  }
  if (floor == NULL)
    titan_unwind_abort("no coroutine floor contains the exhausted Lua thread");
  /* The resumer is blocked in lua_resume(L): its innermost boundary is the
  ** nearest head above the exhausted thread's outermost boundary. */
  for (o = g->allgc; o != NULL; o = o->next) {
    lua_State *th;
    uintptr_t key;
    if (o->tt != LUA_VTHREAD) continue;
    th = gco2th(o);
    if (th == L || th->errorJmp == NULL) continue;
    key = titan_unwind_key(th->errorJmp);
    if (position < key && key < floor->stack_high &&
        (resumer == NULL || key < best)) {
      resumer = th;
      best = key;
    }
  }
  if (resumer == NULL)
    titan_unwind_abort("no resumer found for an exhausted Lua thread");
  titan_unwind_close_thread(L, resumer);
  return resumer;
}

/* Mark the floor at the bottom of the chain that holds `lj`, if that chain
** belongs to a Titan coroutine, as abandoned: a cleanup that then closes its
** own thread reaches the floor with LUA_OK and must still finish unwinding. */
static void titan_unwind_mark_floor(lua_longjmp *lj) {
  while (lj->previous != NULL) lj = lj->previous;
  if (lj->status == TITAN_STATUS_FLOOR)
    ((titan_unwind_floor *)lj)->unwinding = 1;
}

l_noret titan_unwind(lua_State *L) {
  for (;;) {
    lua_longjmp *outermost = NULL;
    lua_longjmp *lj;
    for (lj = L->errorJmp; lj != NULL; lj = lj->previous) {
      if (lj->status == TITAN_STATUS_FINALLY ||
          lj->status == TITAN_STATUS_FLOOR) {
        titan_unwind_mark_floor(lj);
        lj->status = TITAN_STATUS_UNWIND;
        TITAN_LONGJMP(lj->b);
      }
      outermost = lj;
    }
    L = titan_unwind_cross(L, outermost);
  }
}

/* Implementation notes: doc/implementation/lua-interop-internals.md#dynamic-boundary-conversion */
const char *titan_found_type_name(lua_State *L, const TValue *v) {
  if (ttisfulluserdata(v)) {
    Udata *ud = uvalue(v);
    TValue key;
    TValue name;
    setpvalue(&key, (void *)ud->metatable);
    lu_byte tag = luaH_get(hvalue(&G(L)->l_registry), &key, &name);
    if (!tagisempty(tag) && ttisstring(&name)) {
      return getstr(tsvalue(&name));
    }
    return "userdata";
  }
  return lua_typename(L, ttype(v));
}

#ifdef TITAN_BUILD_ABI3
static const TitanTransferEntry *titan_callable_entry(lua_State *, CClosure *, int);
#endif

/* Implementation notes: doc/implementation/lua-interop-internals.md#the-two-lua-stack-entries-genluaentry */
CClosure *titan_lua_entry_unwrap(lua_State *L, CClosure *fn, void *native) {
#ifdef TITAN_BUILD_ABI3
  (void)titan_callable_entry(L, fn, 1);
#endif
  while (fn->nupvalues >= 6 &&
         ttisfulluserdata(&fn->upvalue[0]) &&
         ttislightuserdata(&fn->upvalue[3]) &&
         pvalue(&fn->upvalue[3]) == TITAN_BRAND &&
         ttislightuserdata(&fn->upvalue[2]) &&
         ttislcf(&fn->upvalue[fn->nupvalues - 1]) &&
         ttisCclosure(&fn->upvalue[fn->nupvalues - 2]) &&
         pvalue(&fn->upvalue[2]) != native) {
    CClosure *source = clCvalue(&fn->upvalue[fn->nupvalues - 2]);
    if (TITAN_UNLIKELY(source->f != fn->f ||
                       source->nupvalues + 1 != fn->nupvalues)) {
      luaL_error(L, "invalid callable Lua-entry source");
    }
    fn = source;
  }
#ifdef TITAN_BUILD_ABI3
  if (pvalue(&fn->upvalue[2]) != native)
    luaL_error(L, "wrong Titan Lua-entry owner");
#endif
  return fn;
}

CClosure *titan_strict_entry_carrier(lua_State *L, lua_CFunction lua_entry,
                                     lua_CFunction strict_entry,
                                     size_t native_size) {
  StkId func = L->ci->func.p;
  ptrdiff_t raw_nargs = L->top.p - func - 1;
  if (TITAN_UNLIKELY(raw_nargs < 1 || !ttisCclosure(s2v(func + 1)))) {
    luaL_error(L, "invalid Titan strict-call carrier");
  }
  CClosure *fn = clCvalue(s2v(func + 1));
#ifdef TITAN_BUILD_ABI3
  if (!titan_callable_entry(L, fn, 1)->coercive)
    luaL_error(L, "invalid Titan strict-call closure");
#endif
  if (TITAN_UNLIKELY(fn->nupvalues < 5 ||
                     fn->f != lua_entry ||
                     !ttisfulluserdata(&fn->upvalue[0]) ||
                     !ttislightuserdata(&fn->upvalue[1]) ||
                     !ttislightuserdata(&fn->upvalue[2]) ||
                     !ttislcf(&fn->upvalue[fn->nupvalues - 1]) ||
                     fvalue(&fn->upvalue[fn->nupvalues - 1]) != strict_entry)) {
    luaL_error(L, "invalid Titan strict-call closure");
  }
  Udata *mod = uvalue(&fn->upvalue[0]);
  if (TITAN_UNLIKELY(mod->len < native_size)) {
    luaL_error(L, "mistagged Titan strict-call closure");
  }
  return fn;
}

CClosure *titan_strict_adapter_carrier(lua_State *L, void *adapter,
                                       lua_CFunction strict_entry,
                                       size_t native_size) {
  StkId func = L->ci->func.p;
  ptrdiff_t raw_nargs = L->top.p - func - 1;
  if (TITAN_UNLIKELY(raw_nargs < 1 || !ttisCclosure(s2v(func + 1)))) {
    luaL_error(L, "invalid callable strict-relay carrier");
  }
  CClosure *fn = clCvalue(s2v(func + 1));
#ifdef TITAN_BUILD_ABI3
  if (titan_callable_entry(L, fn, 1)->coercive)
    luaL_error(L, "invalid callable strict-relay wrapper");
#endif
  if (TITAN_UNLIKELY(fn->nupvalues < 6 ||
                     !ttisfulluserdata(&fn->upvalue[0]) ||
                     !ttislightuserdata(&fn->upvalue[1]) ||
                     !ttislightuserdata(&fn->upvalue[2]) ||
                     !ttislightuserdata(&fn->upvalue[3]) ||
                     !ttisCclosure(&fn->upvalue[fn->nupvalues - 2]) ||
                     !ttislcf(&fn->upvalue[fn->nupvalues - 1]) ||
                     pvalue(&fn->upvalue[2]) != adapter ||
                     pvalue(&fn->upvalue[3]) != TITAN_BRAND ||
                     fvalue(&fn->upvalue[fn->nupvalues - 1]) != strict_entry)) {
    luaL_error(L, "invalid callable strict-relay wrapper");
  }
  Udata *mod = uvalue(&fn->upvalue[0]);
  if (TITAN_UNLIKELY(mod->len < native_size)) {
    luaL_error(L, "invalid callable strict-relay wrapper");
  }
  return fn;
}

void titan_lua_entry_pad_nil(lua_State *L, ptrdiff_t missing) {
  luaD_checkstack(L, (int)missing);
  if (L->ci->top.p < L->top.p + missing)
    L->ci->top.p = L->top.p + missing;
  while (missing-- > 0) {
    setnilvalue2s(L->top.p);
    L->top.p++;
  }
}

#ifdef TITAN_BUILD_ABI3
/* All reads on the successful dispatch path are raw and stack-neutral.
** The registry lookup by actual Udata identity must precede trusting even
** the module resolver: arbitrary user data can have the same payload size. */
static Udata *titan_active_owner(lua_State *L, Udata *module, int initializing) {
    Udata *guard = titan_activation(L, module);
    if (!guard) return NULL;
    Table *registry = hvalue(&G(L)->l_registry);
    TValue value;
    const TitanActivation *activation = (const TitanActivation *)getudatamem(guard);
    if (!tagisempty(luaH_getstr(registry, tsvalue(&guard->uv[0].uv), &value))) {
        if (ttisfulluserdata(&value) && uvalue(&value) == module)
            return guard;
    }
    else if (initializing && ttisthread(&guard->uv[1].uv)) {
        /* Lua unlinks a TBC slot *before* calling __close. Require the
        ** exact live guard as well, even if entering the closer itself
        ** failed for lack of memory or an intervening hook reentered. */
        lua_State *thread = thvalue(&guard->uv[1].uv);
        if (savestack(thread, thread->tbclist.p) >= activation->level &&
            savestack(thread, thread->top.p) > activation->level) {
            const TValue *slot = s2v(restorestack(thread, activation->level));
            if (ttisfulluserdata(slot) && uvalue(slot) == guard)
                return guard;
        }
    }
    return NULL;
}

static Udata *titan_callable_owner(lua_State *L, Udata *module, int initializing) {
    Udata *guard = titan_active_owner(L, module, initializing);
    if (!guard) luaL_error(L, "noncanonical Titan callable owner");
    return guard;
}

/* The concrete metatable maps each Interface metatable to an ephemeron
** table: emitter module -> its list of registered method vectors. Erasure
** can merge the tags of different applied pairs. The serial preserves the
** first dynamic conversion independently of the hash order. */
typedef struct TitanWitness {
    lua_Integer serial;
    int fields;
    int methods;
    TitanInterfaceFactory create;
    TitanInterfaceMethod entries[];
} TitanWitness;

static lua_Integer titan_metatable_brand(Table *mt) {
    TValue key, value;
    setpvalue(&key, TITAN_BRAND);
    if (!mt || tagisempty(luaH_get(mt, &key, &value)) || !ttisinteger(&value))
        return 0;
    return ivalue(&value);
}

static Table *titan_witnesses(lua_State *L, Table *source, Table *target) {
    TValue key, value;
    sethvalue(L, &key, target);
    if (tagisempty(luaH_get(source, &key, &value))) return NULL;
    if (!ttistable(&value)) luaL_error(L, "invalid Titan Interface witnesses");
    return hvalue(&value);
}

static Udata *titan_witness_link(lua_State *L, const TValue *value) {
    if (ttisnil(value)) return NULL;
    if (!ttisfulluserdata(value)) luaL_error(L, "invalid Titan Interface witness");
    Udata *row = uvalue(value);
    if (row->nuvalue != 2 || row->len < sizeof(TitanWitness) || !ttisfulluserdata(&row->uv[0].uv))
        luaL_error(L, "invalid Titan Interface witness");
    return row;
}

static Udata *titan_witness_head(lua_State *L, Table *pair, Udata *emitter) {
    TValue key, value;
    setuvalue(L, &key, emitter);
    if (tagisempty(luaH_get(pair, &key, &value))) return NULL;
    return titan_witness_link(L, &value);
}

static Table *titan_witness_table(lua_State *L, Table *concrete_mt, Table *interface_mt) {
    Table *pair = titan_witnesses(L, concrete_mt, interface_mt);
    if (pair) return pair;
    lua_createtable(L, 1, 1);
    lua_createtable(L, 0, 1);
    lua_pushliteral(L, "k");
    lua_setfield(L, -2, "__mode");
    lua_setmetatable(L, -2);
    lua_pushinteger(L, 0);
    lua_rawseti(L, -2, 1);
    pair = titan_witnesses(L, concrete_mt, interface_mt);
    if (!pair) {
        pair = hvalue(s2v(L->top.p - 1));
        sethvalue2s(L, L->top.p, concrete_mt);
        L->top.p++;
        sethvalue2s(L, L->top.p, interface_mt);
        L->top.p++;
        lua_pushvalue(L, -3);
        lua_rawset(L, -3);
        lua_pop(L, 1);
    }
    lua_pop(L, 1);
    return pair;
}

void titan_interface_witness(lua_State *L, Udata *emitter, Table *concrete_mt,
                             Table *interface_mt, int fields, int methods,
                             const TitanInterfaceMethod *entries, TitanInterfaceFactory create) {
    lua_Integer brand = titan_metatable_brand(concrete_mt);
    if (!emitter || emitter->len < sizeof(TitanModuleData) || lua_gettop(L) < 1 ||
        !ttisfulluserdata(s2v(L->top.p - 1)) || uvalue(s2v(L->top.p - 1)) != emitter ||
        (brand != TITAN_RECORD && brand != TITAN_UNION) ||
        titan_metatable_brand(interface_mt) != TITAN_INTERFACE || !create ||
        fields < 0 || fields > USHRT_MAX - 2 || methods < 0 ||
        (size_t)methods > (SIZE_MAX - sizeof(TitanWitness)) / sizeof(*entries) ||
        (methods && !entries) || (!fields && !methods))
        luaL_error(L, "invalid Titan Interface registration");
    for (int i = 0; i < methods; ++i)
        if (!entries[i]) luaL_error(L, "missing Titan Interface method");
    /* A trusted initializer can install witnesses even when no first-class
    ** functions were declared in the casting module. */
    if (!titan_activation(L, emitter)) {
        const TitanModuleData *data = (const TitanModuleData *)getudatamem(emitter);
        if (!data->symbols) luaL_error(L, "invalid Titan Interface emitter");
        const TitanTransferModule *manifest = data->symbols(TITAN_TRANSFER_MANIFEST_SYMBOL);
        if (!manifest || manifest->entry_count)
            luaL_error(L, "invalid Titan Interface emitter");
        titan_activate(L, manifest, data->symbols, NULL, NULL);
    }
    (void)titan_callable_owner(L, emitter, 1);
    luaL_checkstack(L, 6, "registering a Titan Interface");
    size_t method_bytes = (size_t)methods * sizeof(*entries);
    TitanWitness *witness = lua_newuserdatauv(L, sizeof(*witness) + method_bytes, 2);
    Udata *row = uvalue(s2v(L->top.p - 1));
    witness->create = create;
    witness->fields = fields;
    witness->methods = methods;
    if (methods) memcpy(witness->entries, entries, method_bytes);
    Table *pair = titan_witness_table(L, concrete_mt, interface_mt);
    Udata *previous = titan_witness_head(L, pair, emitter);
    if (previous) {
        titan_pushmodule(L, previous);
        lua_setiuservalue(L, -2, 2);
    }
    titan_pushmodule(L, emitter);
    lua_setiuservalue(L, -2, 1);
    sethvalue2s(L, L->top.p, pair);
    L->top.p++;
    lua_rawgeti(L, -1, 1);
    if (!lua_isinteger(L, -1) || lua_tointeger(L, -1) == LUA_MAXINTEGER)
        luaL_error(L, "invalid Titan Interface witness order");
    witness->serial = lua_tointeger(L, -1) + 1;
    lua_pop(L, 1);
    lua_pushinteger(L, witness->serial);
    lua_rawseti(L, -2, 1);
    titan_pushmodule(L, emitter);
    titan_pushmodule(L, row);
    lua_rawset(L, -3);
    lua_pop(L, 2);
}

static int titan_wrapper_shape(Udata *wrapper, Table *mt, int fields, int methods) {
    return wrapper && wrapper->metatable == mt &&
        titan_metatable_brand(mt) == TITAN_INTERFACE &&
        fields >= 0 && fields <= USHRT_MAX - 2 && wrapper->nuvalue == fields + 2 &&
        methods >= 0 && wrapper->len % sizeof(TitanInterfaceMethod) == 0 &&
        wrapper->len / sizeof(TitanInterfaceMethod) == (size_t)methods &&
        ttisfulluserdata(&wrapper->uv[0].uv) && ttisfulluserdata(&wrapper->uv[1].uv);
}

TitanInterfaceMethod titan_interface_method(lua_State *L, Udata *wrapper, Table *expected_mt,
                                            int fields, int methods, int ordinal) {
    if (!titan_wrapper_shape(wrapper, expected_mt, fields, methods) ||
        ordinal < 0 || ordinal >= methods)
        luaL_error(L, "malformed Titan Interface wrapper");
    Udata *emitter = uvalue(&wrapper->uv[0].uv);
    Udata *concrete = uvalue(&wrapper->uv[1].uv);
    (void)titan_callable_owner(L, emitter, 1);
    Table *pair = concrete->metatable ? titan_witnesses(L, concrete->metatable, expected_mt) : NULL;
    for (Udata *row = pair ? titan_witness_head(L, pair, emitter) : NULL;
         row; row = titan_witness_link(L, &row->uv[1].uv)) {
        const TitanWitness *witness = (const TitanWitness *)getudatamem(row);
        if (witness->fields == fields && witness->methods == methods &&
            row->len - sizeof(*witness) == wrapper->len &&
            uvalue(&row->uv[0].uv) == emitter &&
            !memcmp(witness->entries, getudatamem(wrapper), wrapper->len))
            return witness->entries[ordinal];
    }
    luaL_error(L, "unregistered Titan Interface method vector");
    return NULL;
}

int titan_interface_coerce(lua_State *L, const TValue *source, Table *expected_mt,
                           int test_only, TValue *out) {
    if (!ttisfulluserdata(source) || titan_metatable_brand(expected_mt) != TITAN_INTERFACE)
        return 0;
    Udata *concrete = uvalue(source);
    if (concrete->metatable == expected_mt) {
        if (!test_only) setobj(L, out, source);
        return 1;
    }
    lua_Integer brand = titan_metatable_brand(concrete->metatable);
    if (brand != TITAN_RECORD && brand != TITAN_UNION) return 0;
    Table *pair = titan_witnesses(L, concrete->metatable, expected_mt);
    if (!pair) return 0;

    /* No allocation or arbitrary Lua iteration on the predicate path. Only
    ** the hash part can contain userdata keys; array slot 1 is the serial. */
    const TitanWitness *first = NULL;
    Udata *emitter = NULL;
    for (unsigned i = 0; i < sizenode(pair); ++i) {
        const TValue *value = gval(gnode(pair, i));
        if (isempty(value)) continue;
        Udata *row = titan_witness_link(L, value);
        Udata *owner = uvalue(&row->uv[0].uv);
        if (!titan_active_owner(L, owner, 1)) continue;
        do {
            const TitanWitness *candidate = (const TitanWitness *)getudatamem(row);
            if (!first || candidate->serial < first->serial) {
                first = candidate;
                emitter = owner;
            }
            row = titan_witness_link(L, &row->uv[1].uv);
        } while (row);
    }
    if (!first) return 0;
    if (test_only) return 1;
    first->create(L, emitter, concrete, out);
    if (!ttisfulluserdata(out) ||
        !titan_wrapper_shape(uvalue(out), expected_mt, first->fields, first->methods) ||
        uvalue(&uvalue(out)->uv[0].uv) != emitter ||
        uvalue(&uvalue(out)->uv[1].uv) != concrete ||
        (first->methods && memcmp(first->entries, getudatamem(uvalue(out)), uvalue(out)->len)))
        luaL_error(L, "invalid Titan Interface factory result");
    return 1;
}

static const TitanTransferEntry *titan_callable_row(lua_State *L, Udata *guard,
                                                     void *native) {
    TValue key, value;
    setpvalue(&key, native);
    if (!native || tagisempty(luaH_get(guard->metatable, &key, &value)) ||
        !ttislightuserdata(&value))
        luaL_error(L, "Titan closure entry is absent from its module manifest");
    return (const TitanTransferEntry *)pvalue(&value);
}

/* A realized adapter preserves the source prefix and adds one immediate
** source before its strict trailer. Each step decreases nupvalues, including
** for a forged chain. Never dereference the key supplied by the closure. */
static const TitanTransferEntry *titan_callable_entry(lua_State *L, CClosure *fn,
                                                      int initializing) {
    const TitanTransferEntry *outer = NULL;
    for (;;) {
        if (!fn || fn->nupvalues < 5 || !ttislightuserdata(&fn->upvalue[1]) ||
            !ttislightuserdata(&fn->upvalue[3]) || pvalue(&fn->upvalue[3]) != TITAN_BRAND)
            luaL_error(L, "invalid Titan callable header");
        if (!ttisfulluserdata(&fn->upvalue[0]))
            luaL_error(L, "invalid Titan closure module");
        if (!ttislightuserdata(&fn->upvalue[2]))
            luaL_error(L, "invalid Titan closure native entry");
        if (!ttislcf(&fn->upvalue[fn->nupvalues - 1]))
            luaL_error(L, "invalid Titan closure strict entry");
        Udata *guard = titan_callable_owner(L, uvalue(&fn->upvalue[0]), initializing);
        const TitanTransferEntry *entry = titan_callable_row(L, guard, pvalue(&fn->upvalue[2]));
        if (pvalue(&fn->upvalue[1]) != entry->callable_key ||
            fvalue(&fn->upvalue[fn->nupvalues - 1]) != entry->strict)
            luaL_error(L, "Titan callable does not match its manifest entry");
        if (!outer) outer = entry;
        if (entry->coercive) {
            if (fn->f != entry->coercive || fn->nupvalues != entry->capture_count + 5)
                luaL_error(L, "invalid Titan callable capture shape");
            return outer;
        }
        if (fn->nupvalues < 6 || !ttisCclosure(&fn->upvalue[fn->nupvalues - 2]))
            luaL_error(L, "invalid adjusted closure capture");
        CClosure *source = clCvalue(&fn->upvalue[fn->nupvalues - 2]);
        if (source->nupvalues + 1 != fn->nupvalues || source->f != fn->f)
            luaL_error(L, "invalid adjusted closure source");
        fn = source;
    }
}

const TitanTransferEntry *titan_transfer_entry(lua_State *L, CClosure *fn) {
    return titan_callable_entry(L, fn, 0);
}

const TitanTransferModule *titan_transfer_manifest(lua_State *L, Udata *module) {
    Udata *guard = titan_callable_owner(L, module, 0);
    const TitanActivation *activation = (const TitanActivation *)getudatamem(guard);
    return activation->manifest;
}

const TitanTransferEntry *titan_transfer_resolve(lua_State *L, Udata *module,
                                                  const void *token) {
    const TitanTransferModule *manifest = titan_transfer_manifest(L, module);
    for (unsigned i = 0; i < manifest->entry_count; ++i) {
        if (token == &manifest->entries[i]) return &manifest->entries[i];
    }
    luaL_error(L, "closure transfer entry belongs to a different provider or is invalid");
    return NULL;
}

int titan_callable_matches(lua_State *L, CClosure *fn, const TitanStringConst *expected) {
    const TitanTransferEntry *entry = titan_callable_entry(L, fn, 1);
    return expected && titan_runtime_key_equal(entry->callable_key, expected);
}

CClosure *titan_checked_callable(lua_State *L, const TValue *boxed,
                                  const TitanStringConst *key) {
    if (!ttisCclosure(boxed)) luaL_error(L, "expected a Titan callable");
    CClosure *fn = clCvalue(boxed);
    if (!titan_callable_matches(L, fn, key))
        luaL_error(L, "wrong Titan callable signature");
    return fn;
}

/* The closure that an adapter wraps, or NULL for any other closure. */
CClosure *titan_adapter_origin(lua_State *L, CClosure *fn) {
    const TitanTransferEntry *entry = titan_callable_entry(L, fn, 1);
    return entry->coercive ? NULL : clCvalue(&fn->upvalue[fn->nupvalues - 2]);
}

/* ABI 3 reflection. A descriptor is compiler-generated image data, not a
** serial format. Authenticate the image at activation, then check its local
** graph once, on demand. No lookup here loads a module or runs a decoder. */
static int titan_reflect_span(TitanReflectSpan span, size_t size) {
    return span.first <= size && span.count <= size - span.first;
}

static int titan_reflect_optional(uint32_t id, size_t size) {
    return id == TITAN_REFLECT_NONE || id < size;
}

static int titan_reflect_refs(const TitanReflectionModule *a, TitanReflectSpan span, size_t size) {
    if (!titan_reflect_span(span, a->ref_count)) return 0;
    for (uint32_t i = 0; i < span.count; ++i)
        if (a->refs[span.first + i] >= size) return 0;
    return 1;
}

static int titan_reflect_compare(const TitanStringConst *name, const char *bytes, size_t length) {
    size_t count = name->len < length ? name->len : length;
    int order = count ? memcmp(name->data, bytes, count) : 0;
    if (order) return order;
    return (name->len > length) - (name->len < length);
}

static int titan_reflect_before(const TitanReflectionModule *a, uint32_t left, uint32_t right) {
    const TitanStringConst *name = &a->strings[right];
    return titan_reflect_compare(&a->strings[left], name->data, name->len) < 0;
}

static int titan_reflect_signature(const TitanReflectionModule *a,
                                    const TitanReflectSignature *sig, size_t limit) {
    if (!titan_reflect_optional(sig->receiver, limit) ||
        !titan_reflect_optional(sig->vararg, limit) ||
        !titan_reflect_optional(sig->flex, limit) ||
        !titan_reflect_span(sig->inputs, a->formal_count) ||
        !titan_reflect_refs(a, sig->results, limit) || (sig->flags & ~TITAN_SIGNATURE_C_VARARG))
        return 0;
    for (uint32_t i = 0; i < sig->inputs.count; ++i) {
        const TitanReflectFormal *formal = &a->formals[sig->inputs.first + i];
        if (formal->type_id >= limit || !titan_reflect_optional(formal->name, a->string_count) ||
            (formal->flags != 0 && formal->flags != TITAN_FORMAL_NIL &&
             formal->flags != TITAN_FORMAL_FALSE && formal->flags != TITAN_FORMAL_NULL))
            return 0;
    }
    return 1;
}

/* This reader executes on the destination, unlike the compiler probing it.
** Rank is significant even when two C integer types have identical widths. */
static int titan_reflect_enum(const TitanReflectForeign *f) {
    if (f->origin == TITAN_REFLECT_NONE || f->tag == TITAN_REFLECT_NONE ||
        f->fields.count || (f->flags & TITAN_FOREIGN_FAM) || f->extent != -1)
        return 0;
    if (!(f->flags & TITAN_FOREIGN_COMPLETE))
        return !f->rank && !f->bits && !(f->flags & TITAN_FOREIGN_SIGNED);
    switch (f->rank) {
      case 0: return f->bits == CHAR_BIT * sizeof(_Bool) && !(f->flags & TITAN_FOREIGN_SIGNED);
      case 1: return f->bits == CHAR_BIT;
      case 2: return f->bits == CHAR_BIT * sizeof(short);
      case 3: return f->bits == CHAR_BIT * sizeof(int);
      case 4: return f->bits == CHAR_BIT * sizeof(long);
      case 5: return f->bits == CHAR_BIT * sizeof(long long);
#ifdef __SIZEOF_INT128__
      case 6: return f->bits == CHAR_BIT * __SIZEOF_INT128__;
#endif
      default: return 0;
    }
}

static int titan_reflect_foreign(const TitanReflectionModule *a,
                                  const TitanReflectType *type, size_t limit) {
    if (type->detail >= a->foreign_count) return 0;
    const TitanReflectForeign *f = &a->foreign_types[type->detail];
    if (!titan_reflect_optional(f->spelling, a->string_count) ||
        !titan_reflect_optional(f->tag, a->string_count) ||
        !titan_reflect_optional(f->alias, a->string_count) ||
        !titan_reflect_optional(f->origin, a->string_count) ||
        !titan_reflect_refs(a, f->qualifiers, a->string_count) ||
        !titan_reflect_span(f->fields, a->c_field_count) || f->extent < -1 ||
        (f->flags & ~(TITAN_FOREIGN_SIGNED | TITAN_FOREIGN_COMPLETE | TITAN_FOREIGN_FAM)))
        return 0;
    if (type->kind == TITAN_TYPE_C_NAMED) {
        if (f->reference >= a->type_count || f->spelling == TITAN_REFLECT_NONE) return 0;
        const TitanReflectType *decl = &a->types[f->reference];
        if ((decl->kind != TITAN_TYPE_C_STRUCT && decl->kind != TITAN_TYPE_C_UNION &&
             decl->kind != TITAN_TYPE_C_TYPEDEF && decl->kind != TITAN_TYPE_C_ENUM) ||
            decl->detail >= a->foreign_count)
            return 0;
        const TitanReflectForeign *target = &a->foreign_types[decl->detail];
        if (f->origin != target->origin ||
            (f->spelling != target->spelling && f->spelling != target->tag &&
             f->spelling != target->alias)) return 0;
    } else if (f->reference != TITAN_REFLECT_NONE) return 0;
    if (type->kind == TITAN_TYPE_C_INTEGER && (!f->bits || f->spelling == TITAN_REFLECT_NONE))
        return 0;
    if (type->kind == TITAN_TYPE_C_FLOAT && f->spelling == TITAN_REFLECT_NONE) return 0;
    if (type->kind == TITAN_TYPE_C_ENUM) return titan_reflect_enum(f);
    if (type->kind != TITAN_TYPE_C_STRUCT && type->kind != TITAN_TYPE_C_UNION)
        return !f->fields.count && !(f->flags & TITAN_FOREIGN_FAM);
    if (!(f->flags & TITAN_FOREIGN_COMPLETE) && f->fields.count) return 0;
    int flexible = 0;
    for (uint32_t i = 0; i < f->fields.count; ++i) {
        const TitanReflectCField *field = &a->c_fields[f->fields.first + i];
        if (field->name >= a->string_count || field->type_id >= limit ||
            (field->flags & ~TITAN_CFIELD_FLEXIBLE)) return 0;
        if (field->flags & TITAN_CFIELD_FLEXIBLE) {
            const TitanReflectType *tail = &a->types[field->type_id];
            if (i + 1 != f->fields.count || type->kind != TITAN_TYPE_C_STRUCT ||
                tail->kind != TITAN_TYPE_C_ARRAY || a->foreign_types[tail->detail].extent != -1 ||
                field->bit_width != TITAN_REFLECT_NONE) return 0;
            flexible = 1;
        }
    }
    return flexible == !!(f->flags & TITAN_FOREIGN_FAM);
}

static uint32_t titan_reflect_erased(const TitanReflectionModule *a, uint32_t id) {
    if (id == TITAN_REFLECT_NONE) return id;
    uint32_t erased = a->types[id].erased;
    return erased == TITAN_REFLECT_NONE ? id : erased;
}

static int titan_reflect_carriers(const TitanReflectionModule *a,
                                   const TitanReflectSignature *decl,
                                   const TitanReflectSignature *erased) {
    if (decl->flags != erased->flags || decl->inputs.count != erased->inputs.count ||
        decl->results.count != erased->results.count ||
        titan_reflect_erased(a, decl->receiver) != erased->receiver ||
        titan_reflect_erased(a, decl->vararg) != erased->vararg ||
        titan_reflect_erased(a, decl->flex) != erased->flex) return 0;
    for (uint32_t i = 0; i < decl->inputs.count; ++i)
        if (titan_reflect_erased(a, a->formals[decl->inputs.first + i].type_id) !=
            a->formals[erased->inputs.first + i].type_id) return 0;
    for (uint32_t i = 0; i < decl->results.count; ++i)
        if (titan_reflect_erased(a, a->refs[decl->results.first + i]) !=
            a->refs[erased->results.first + i]) return 0;
    return 1;
}

static int titan_reflect_type(const TitanReflectionModule *a, size_t id) {
    const TitanReflectType *type = &a->types[id];
    if (!titan_reflect_refs(a, type->arguments, id) ||
        !titan_reflect_optional(type->name, a->string_count) ||
        (type->qualifier && (type->kind != TITAN_TYPE_ARRAY || type->qualifier > TITAN_REFLECT_VIEW)))
        return 0;
    if (type->erased != TITAN_REFLECT_NONE &&
        (type->erased >= id || a->types[type->erased].erased != TITAN_REFLECT_NONE))
        return 0;
    uint32_t n = type->arguments.count;
    const TitanReflectType *carrier = type->erased == TITAN_REFLECT_NONE ? type : &a->types[type->erased];
    switch (type->kind) {
      case TITAN_TYPE_NIL: case TITAN_TYPE_BOOLEAN: case TITAN_TYPE_INTEGER:
      case TITAN_TYPE_FLOAT: case TITAN_TYPE_STRING: case TITAN_TYPE_VALUE:
        return n == 0 && type->detail == TITAN_REFLECT_NONE && type->erased == TITAN_REFLECT_NONE;
      case TITAN_TYPE_OPTION: case TITAN_TYPE_ARRAY: case TITAN_TYPE_MAP: {
        if (n != (type->kind == TITAN_TYPE_MAP ? 2u : 1u) || type->detail != TITAN_REFLECT_NONE)
            return 0;
        uint32_t first = titan_reflect_erased(a, a->refs[type->arguments.first]);
        if (type->kind == TITAN_TYPE_OPTION &&
            (a->types[first].kind == TITAN_TYPE_VALUE || a->types[first].kind == TITAN_TYPE_OPTION))
            return type->erased == first;
        if (carrier->kind != type->kind || carrier->qualifier != type->qualifier ||
            a->refs[carrier->arguments.first] != first) return 0;
        return n == 1 || a->refs[carrier->arguments.first + 1] ==
                         titan_reflect_erased(a, a->refs[type->arguments.first + 1]);
      }
      case TITAN_TYPE_OWNED_POINTER: case TITAN_TYPE_OWNED_ARRAY:
        return n == 1 && type->detail == TITAN_REFLECT_NONE && carrier == type;
      case TITAN_TYPE_NOMINAL:
        if (type->name == TITAN_REFLECT_NONE || type->detail != TITAN_REFLECT_NONE) return 0;
        if (!n) return type->erased == TITAN_REFLECT_NONE;
        return type->erased != TITAN_REFLECT_NONE &&
               a->types[type->erased].kind == TITAN_TYPE_NOMINAL &&
               a->types[type->erased].name == type->name;
      case TITAN_TYPE_PARAMETER: {
        if (n || type->detail >= a->parameter_count || type->erased == TITAN_REFLECT_NONE) return 0;
        uint32_t constraint = a->parameters[type->detail].constraint;
        if (constraint == TITAN_REFLECT_NONE) return a->types[type->erased].kind == TITAN_TYPE_VALUE;
        if (constraint >= a->type_count || a->types[constraint].kind != TITAN_TYPE_NOMINAL)
            return 0;
        const TitanReflectType *bound = &a->types[constraint];
        return type->erased == (bound->erased == TITAN_REFLECT_NONE ? constraint : bound->erased);
      }
      case TITAN_TYPE_FUNCTION: case TITAN_TYPE_C_FUNCTION: {
        if (n || type->detail >= a->signature_count) return 0;
        const TitanReflectSignature *sig = &a->signatures[type->detail];
        if (!titan_reflect_signature(a, sig, id)) return 0;
        if (type->kind == TITAN_TYPE_FUNCTION)
            return !sig->flags && carrier->kind == type->kind &&
                   titan_reflect_carriers(a, sig, &a->signatures[carrier->detail]);
        return carrier == type && sig->receiver == TITAN_REFLECT_NONE && sig->results.count == 1 &&
               sig->vararg == TITAN_REFLECT_NONE && sig->flex == TITAN_REFLECT_NONE;
      }
      case TITAN_TYPE_C_POINTER: case TITAN_TYPE_C_ARRAY: case TITAN_TYPE_C_TYPEDEF:
        return n == 1 && carrier == type && titan_reflect_foreign(a, type, id);
      case TITAN_TYPE_C_VOID: case TITAN_TYPE_C_NAMED: case TITAN_TYPE_C_INTEGER:
      case TITAN_TYPE_C_FLOAT: case TITAN_TYPE_C_STRUCT: case TITAN_TYPE_C_UNION: case TITAN_TYPE_C_ENUM:
        return !n && carrier == type && titan_reflect_foreign(a, type, id);
      default: return 0;
    }
}

/* Named C edges can close a pointer cycle, never a cycle composed solely of
** typedef aliases. All other structural edges point strictly backwards. */
static int titan_reflect_aliases(const TitanReflectionModule *a, size_t id) {
    for (size_t hops = 0; hops <= a->type_count; ++hops) {
        const TitanReflectType *type = &a->types[id];
        if (type->kind == TITAN_TYPE_C_TYPEDEF)
            id = a->refs[type->arguments.first];
        else if (type->kind == TITAN_TYPE_C_NAMED)
            id = a->foreign_types[type->detail].reference;
        else return 1;
    }
    return 0;
}

static int titan_reflect_members(const TitanReflectionModule *a, TitanReflectSpan span,
                                 int ordered, uint32_t receiver) {
    if (!titan_reflect_refs(a, span, a->callable_count)) return 0;
    uint32_t prior = TITAN_REFLECT_NONE;
    for (uint32_t i = 0; i < span.count; ++i) {
        const TitanReflectCallable *fn = &a->callables[a->refs[span.first + i]];
        uint32_t actual = a->signatures[fn->declared].receiver;
        if (fn->name == TITAN_REFLECT_NONE || fn->slot == TITAN_REFLECT_NONE ||
            (receiver == TITAN_REFLECT_NONE) != (actual == TITAN_REFLECT_NONE) ||
            (actual != TITAN_REFLECT_NONE && (a->types[actual].kind != TITAN_TYPE_NOMINAL ||
                                           a->types[actual].name != receiver)) ||
            (ordered && i && !titan_reflect_before(a, prior, fn->name))) return 0;
        prior = fn->name;
    }
    return 1;
}

static int titan_reflect_nominal(const TitanReflectionModule *a, const TitanReflectNominal *decl,
                                 const Udata *module) {
    if (decl->name >= a->string_count || decl->mt_slot >= module->nuvalue ||
        (decl->flags & ~TITAN_REFLECT_PUBLIC) || !titan_reflect_optional(decl->binder, a->binder_count) ||
        !titan_reflect_span(decl->fields, a->field_count) ||
        !titan_reflect_span(decl->variants, a->variant_count) ||
        !titan_reflect_members(a, decl->methods, decl->brand != TITAN_INTERFACE, decl->name) ||
        !titan_reflect_members(a, decl->statics, 1, TITAN_REFLECT_NONE)) return 0;
    if (decl->binder != TITAN_REFLECT_NONE && a->binders[decl->binder].kind != TITAN_BIND_NOMINAL)
        return 0;
    if (decl->brand == TITAN_UNION) {
        if (decl->fields.count || decl->variants.count > decl->declared_count || !decl->payload ||
            !decl->project || !decl->construct) return 0;
        for (uint32_t i = 0; i < decl->variants.count; ++i) {
            const TitanReflectVariant *arm = &a->variants[decl->variants.first + i];
            if (arm->tag != i || arm->name >= a->string_count ||
                !titan_reflect_span(arm->parts, a->field_count) || arm->constructor >= a->callable_count)
                return 0;
            const TitanReflectCallable *ctor = &a->callables[arm->constructor];
            const TitanReflectSignature *sig = &a->signatures[ctor->declared];
            if (ctor->name != arm->name || ctor->slot == TITAN_REFLECT_NONE ||
                sig->inputs.count != arm->parts.count || sig->results.count != 1 ||
                sig->receiver != TITAN_REFLECT_NONE || sig->vararg != TITAN_REFLECT_NONE ||
                sig->flex != TITAN_REFLECT_NONE) return 0;
            const TitanReflectType *result = &a->types[a->refs[sig->results.first]];
            if (result->kind != TITAN_TYPE_NOMINAL || result->name != decl->name) return 0;
            for (uint32_t j = 0; j < arm->parts.count; ++j) {
                const TitanReflectField *part = &a->fields[arm->parts.first + j];
                const TitanReflectFormal *arg = &a->formals[sig->inputs.first + j];
                if (part->access || part->logical_index != j ||
                    part->name != arg->name || part->type_id != arg->type_id) return 0;
            }
        }
    } else {
        if (decl->brand != TITAN_RECORD && decl->brand != TITAN_INTERFACE) return 0;
        if (decl->variants.count || decl->fields.count > decl->declared_count) return 0;
        if (decl->brand == TITAN_INTERFACE &&
            (decl->fields.count != decl->declared_count || decl->statics.count)) return 0;
        uint32_t prior = 0;
        for (uint32_t i = 0; i < decl->fields.count; ++i) {
            const TitanReflectField *f = &a->fields[decl->fields.first + i];
            if (!f->access || f->logical_index >= decl->declared_count ||
                (i && f->logical_index <= prior) ||
                (decl->brand == TITAN_INTERFACE && !(f->flags & TITAN_REFLECT_FIELD_CONST))) return 0;
            prior = f->logical_index;
        }
    }
    return 1;
}

static int titan_reflect_arena(const TitanReflectionModule *a, const Udata *module) {
#define TABLE(n, rows) ((n) <= UINT32_MAX && (n) <= SIZE_MAX / sizeof(*(rows)) && (!(n) || (rows)))
    if (!TABLE(a->string_count, a->strings) || !TABLE(a->ref_count, a->refs) ||
        !TABLE(a->type_count, a->types) || !TABLE(a->binder_count, a->binders) ||
        !TABLE(a->parameter_count, a->parameters) || !TABLE(a->signature_count, a->signatures) ||
        !TABLE(a->formal_count, a->formals) || !TABLE(a->field_count, a->fields) ||
        !TABLE(a->variant_count, a->variants) || !TABLE(a->callable_count, a->callables) ||
        !TABLE(a->nominal_count, a->nominals) || !TABLE(a->foreign_count, a->foreign_types) ||
        !TABLE(a->c_field_count, a->c_fields) || !TABLE(a->owned_count, a->owned) ||
        a->callable_count != a->transfer->entry_count) return 0;
#undef TABLE
    for (size_t i = 0; i < a->string_count; ++i)
        if (a->strings[i].len && !a->strings[i].data) return 0;
    for (size_t i = 0; i < a->parameter_count; ++i) {
        const TitanReflectParameter *param = &a->parameters[i];
        if (param->name >= a->string_count ||
            !titan_reflect_optional(param->constraint, a->type_count) ||
            (param->constraint != TITAN_REFLECT_NONE &&
             a->types[param->constraint].kind != TITAN_TYPE_NOMINAL)) return 0;
    }
    size_t next = 0;
    for (size_t i = 0; i < a->binder_count; ++i) {
        const TitanReflectBinder *binder = &a->binders[i];
        if (binder->name >= a->string_count || binder->module >= a->string_count ||
            !titan_reflect_optional(binder->owner, a->string_count) ||
            binder->kind < TITAN_BIND_NOMINAL || binder->kind > TITAN_BIND_STATIC ||
            (binder->kind == TITAN_BIND_FUNC) != (binder->owner == TITAN_REFLECT_NONE) ||
            binder->parameters.first != next || !binder->parameters.count ||
            binder->parameters.count > 100 || !titan_reflect_span(binder->parameters, a->parameter_count))
            return 0;
        next += binder->parameters.count;
    }
    if (next != a->parameter_count) return 0;
    for (size_t i = 0; i < a->type_count; ++i)
        if (!titan_reflect_type(a, i)) return 0;
    for (size_t i = 0; i < a->type_count; ++i)
        if (a->types[i].kind == TITAN_TYPE_C_NAMED && !titan_reflect_aliases(a, i)) return 0;
    for (size_t i = 0; i < a->signature_count; ++i)
        if (!titan_reflect_signature(a, &a->signatures[i], a->type_count)) return 0;
    for (size_t i = 0; i < a->field_count; ++i) {
        const TitanReflectField *field = &a->fields[i];
        if (field->name >= a->string_count || field->type_id >= a->type_count ||
            (field->flags & ~TITAN_REFLECT_FIELD_CONST)) return 0;
    }
    for (size_t i = 0; i < a->callable_count; ++i) {
        const TitanReflectCallable *fn = &a->callables[i];
        if (!titan_reflect_optional(fn->name, a->string_count) ||
            !titan_reflect_optional(fn->binder, a->binder_count) ||
            (fn->binder != TITAN_REFLECT_NONE && a->binders[fn->binder].kind == TITAN_BIND_NOMINAL) ||
            !titan_reflect_optional(fn->slot, module->nuvalue) ||
            fn->declared >= a->signature_count || fn->erased >= a->signature_count ||
            a->signatures[fn->declared].flags ||
            !titan_reflect_carriers(a, &a->signatures[fn->declared], &a->signatures[fn->erased])) return 0;
    }
    for (size_t i = 0; i < a->nominal_count; ++i)
        if (!titan_reflect_nominal(a, &a->nominals[i], module) ||
            (i && !titan_reflect_before(a, a->nominals[i-1].name, a->nominals[i].name))) return 0;
    for (size_t i = 0; i < a->owned_count; ++i) {
        const TitanReflectOwned *owned = &a->owned[i];
        if (owned->mt_slot >= module->nuvalue || owned->surface >= a->string_count ||
            owned->type_id >= a->type_count || !owned->element_size) return 0;
        uint32_t kind = a->types[owned->type_id].kind;
        if (kind != TITAN_TYPE_OWNED_ARRAY && kind != TITAN_TYPE_OWNED_POINTER) return 0;
    }
    return 1;
}

/* A value can be inspected by its own initializer. Name lookup still has to
** start from the published state; neither path admits a failed initializer. */
static const TitanReflectionModule *titan_reflection(lua_State *L, Udata *module) {
    Udata *guard = titan_active_owner(L, module, 1);
    if (!guard) return NULL;
    TitanActivation *activation = (TitanActivation *)getudatamem(guard);
    const TitanReflectionModule *a = activation->reflection;
    if (a && !activation->reflection_checked) {
        if (!titan_reflect_arena(a, module))
            luaL_error(L, "invalid Titan reflection arena for '%s'", activation->manifest->name);
        activation->reflection_checked = 1;
    }
    return a;
}

static Table *titan_reflect_mt(lua_State *L, Udata *module, uint32_t slot, uint32_t brand) {
    const TValue *field = &module->uv[slot].uv;
    if (ttistable(field)) {
        Table *mt = hvalue(field);
        if (titan_metatable_brand(mt) == brand && titan_codec_module(mt) == module) return mt;
    }
    luaL_error(L, "invalid Titan reflection metatable");
    return NULL;
}

int titan_reflect_named(lua_State *L, const char *name, size_t length, TitanReflectView *out) {
    size_t dot = length;
    while (dot && name[dot - 1] != '.') --dot;
    if (dot < 2 || dot == length || !titan_path_push_canonical_module(L, name, dot - 1)) return 0;
    Udata *module = uvalue(s2v(L->top.p - 1));
    lua_pop(L, 1);
    const TitanReflectionModule *a = titan_reflection(L, module);
    if (!a) return 0;
    size_t lo = 0, hi = a->nominal_count;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        const TitanReflectNominal *entry = &a->nominals[mid];
        int order = titan_reflect_compare(&a->strings[entry->name], name, length);
        if (!order) {
            titan_reflect_mt(L, module, entry->mt_slot, entry->brand);
            *out = (TitanReflectView){module, a, (uint32_t)mid, NULL};
            return 1;
        }
        if (order < 0) lo = mid + 1;
        else hi = mid;
    }
    return 0;
}

int titan_reflect_metatable(lua_State *L, Table *mt, TitanReflectView *out) {
    Udata *module = titan_codec_module(mt);
    const TitanReflectionModule *a = titan_reflection(L, module);
    if (!a) return 0;
    for (size_t i = 0; i < a->nominal_count; ++i) {
        const TitanReflectNominal *entry = &a->nominals[i];
        const TValue *slot = &module->uv[entry->mt_slot].uv;
        if (ttistable(slot) && hvalue(slot) == mt) {
            titan_reflect_mt(L, module, entry->mt_slot, entry->brand);
            *out = (TitanReflectView){module, a, (uint32_t)i, NULL};
            return 1;
        }
    }
    return 0;
}

const TitanTransferCodec *titan_generated_codec(lua_State *L, Table *mt) {
    lua_Integer brand = titan_metatable_brand(mt);
    if (brand != TITAN_RECORD && brand != TITAN_UNION) return NULL;
    Udata *module = titan_codec_module(mt);
    Udata *guard = titan_active_owner(L, module, 1);
    if (!guard) luaL_error(L, "invalid Titan codec owner");
    const TitanActivation *activation = (const TitanActivation *)getudatamem(guard);
    const TitanCodecModule *table = activation->codecs;
    if (!table) return NULL;

    TValue key, slot;
    sethvalue(L, &key, mt);
    if (!tagisempty(luaH_get(guard->metatable, &key, &slot)) && ttisinteger(&slot) &&
        (lua_Unsigned)ivalue(&slot) < table->count) {
        size_t index = (size_t)ivalue(&slot);
        const TitanReflectNominal *nominal = &table->arena->nominals[index];
        const TValue *actual = &module->uv[nominal->mt_slot].uv;
        if (nominal->brand == brand && ttistable(actual) && hvalue(actual) == mt)
            return table->entries[index];
    }
    /* A type can be used in its own initializer, before publication has
    ** built the index. Use the same canonical metatable and row checks. */
    if (ttisthread(&guard->uv[1].uv)) {
        TitanReflectView view;
        if (titan_reflect_metatable(L, mt, &view))
            return titan_codec_row(L, table, view.index);
    }
    luaL_error(L, "invalid Titan codec metatable");
    return NULL;
}

int titan_reflect_callable(lua_State *L, CClosure *fn, TitanReflectView *out) {
    if (!fn || fn->nupvalues < 4 || !ttislightuserdata(&fn->upvalue[3]) ||
        pvalue(&fn->upvalue[3]) != TITAN_BRAND) return 0;
    const TitanTransferEntry *entry = titan_callable_entry(L, fn, 1);
    Udata *module = uvalue(&fn->upvalue[0]);
    const TitanReflectionModule *a = titan_reflection(L, module);
    if (!a) return 0;
    size_t id = (size_t)(entry - a->transfer->entries);
    *out = (TitanReflectView){module, a, (uint32_t)id, NULL};
    return 1;
}

int titan_reflect_owned(lua_State *L, Table *mt, TitanReflectView *out) {
    if (titan_metatable_brand(mt) != TITAN_OWNED) return 0;
    Udata *module = titan_codec_module(mt);
    if (!module) {
        TValue key, value;
        setpvalue(&key, TITAN_MT_TYPE);
        if (tagisempty(luaH_get(mt, &key, &value)) || !ttisstring(&value)) return 0;
        TString *surface = tsvalue(&value);
        const TitanOwnedBuiltin *b = titan_owned_find_builtin(getstr(surface), tsslen(surface));
        if (!b || titan_owned_builtin_metatable(L, b, 0) != mt) return 0;
        *out = (TitanReflectView){NULL, NULL, TITAN_REFLECT_NONE, b};
        return 1;
    }
    const TitanReflectionModule *a = titan_reflection(L, module);
    if (!a) return 0;
    for (size_t i = 0; i < a->owned_count; ++i) {
        const TitanReflectOwned *entry = &a->owned[i];
        const TValue *slot = &module->uv[entry->mt_slot].uv;
        if (!ttistable(slot) || hvalue(slot) != mt) continue;
        if (a->types[entry->type_id].kind == TITAN_TYPE_OWNED_ARRAY &&
            (lua_Unsigned)titan_owned_mt_elem_size(mt) != entry->element_size)
            luaL_error(L, "invalid reflected owned Array extent");
        *out = (TitanReflectView){module, a, (uint32_t)i, NULL};
        return 1;
    }
    return 0;
}

static const TitanReflectNominal *titan_reflect_decl(lua_State *L, const TitanReflectView *view) {
    const TitanReflectionModule *a = titan_reflection(L, view->module);
    if (!a || a != view->arena || view->index >= a->nominal_count)
        luaL_error(L, "invalid Titan reflection view");
    const TitanReflectNominal *decl = &a->nominals[view->index];
    titan_reflect_mt(L, view->module, decl->mt_slot, decl->brand);
    return decl;
}

void titan_reflect_member(lua_State *L, const TitanReflectView *view,
                          uint32_t group, lua_Integer ordinal, TValue *out) {
    const TitanReflectNominal *decl = titan_reflect_decl(L, view);
    const TitanReflectionModule *a = view->arena;
    TitanReflectSpan span;
    switch (group) {
      case TITAN_REFLECT_METHOD: span = decl->methods; break;
      case TITAN_REFLECT_STATIC: span = decl->statics; break;
      case TITAN_REFLECT_VARIANT: span = decl->variants; break;
      default: luaL_error(L, "unknown reflected member kind"); return;
    }
    if (ordinal < 1 || (lua_Unsigned)ordinal > span.count)
        luaL_error(L, "unknown reflected member");
    uint32_t index = span.first + (uint32_t)(ordinal - 1);
    uint32_t callable = group == TITAN_REFLECT_VARIANT ? a->variants[index].constructor : a->refs[index];
    const TitanReflectCallable *fn = &a->callables[callable];
    const TValue *slot = &view->module->uv[fn->slot].uv;
    if (!ttisCclosure(slot) ||
        titan_callable_entry(L, clCvalue(slot), 1) != &a->transfer->entries[callable] ||
        uvalue(&clCvalue(slot)->upvalue[0]) != view->module)
        luaL_error(L, "invalid reflected member closure");
    setobj(L, out, slot);
}

static const TitanReflectNominal *titan_reflect_object(lua_State *L, Udata *object,
                                                       TitanReflectView *view) {
    if (!object || !titan_reflect_metatable(L, object->metatable, view))
        luaL_error(L, "unknown reflected receiver");
    return &view->arena->nominals[view->index];
}

void titan_reflect_union(lua_State *L, Udata *object, lua_Integer *tag, lua_Integer *count) {
    TitanReflectView view;
    const TitanReflectNominal *decl = titan_reflect_object(L, object, &view);
    if (decl->brand != TITAN_UNION) luaL_error(L, "expected a reflected union");
    TValue t = {0}, n = {0};
    decl->payload(L, object, 0, &t);
    decl->payload(L, object, -1, &n);
    if (!ttisinteger(&t) || !ttisinteger(&n) || ivalue(&t) < 0 ||
        (lua_Unsigned)ivalue(&t) >= decl->declared_count || ivalue(&n) < 0 ||
        ivalue(&n) > USHRT_MAX - 1 ||
        ((lua_Unsigned)ivalue(&t) < decl->variants.count &&
         (lua_Unsigned)ivalue(&n) != view.arena->variants[decl->variants.first + ivalue(&t)].parts.count))
        luaL_error(L, "invalid reflected union payload");
    *tag = ivalue(&t);
    *count = ivalue(&n);
}

static const TitanReflectField *titan_reflect_ordinal(lua_State *L, Udata *object,
        const TitanReflectView *view, const TitanReflectNominal *decl, lua_Integer ordinal) {
    if (ordinal > 0) {
        if (decl->brand == TITAN_UNION) {
            lua_Integer tag, count;
            titan_reflect_union(L, object, &tag, &count);
            if (ordinal <= count) return NULL;
        } else if ((lua_Unsigned)ordinal <= decl->fields.count) {
            return &view->arena->fields[decl->fields.first + ordinal - 1];
        }
    }
    luaL_error(L, "reflected field index out of bounds");
    return NULL;
}

void titan_reflect_field(lua_State *L, Udata *object, lua_Integer ordinal,
                         TValue *value, int write) {
    TitanReflectView view;
    const TitanReflectNominal *decl = titan_reflect_object(L, object, &view);
    const TitanReflectField *field = titan_reflect_ordinal(L, object, &view, decl, ordinal);
    if (write && (!field || (field->flags & TITAN_REFLECT_FIELD_CONST)))
        luaL_error(L, "read-only reflected field");
    if (field) field->access(L, view.module, object, value, write);
    else decl->payload(L, object, ordinal, value);
}

void titan_reflect_project(lua_State *L, Udata *object, lua_Integer ordinal, TValue *out) {
    TitanReflectView view;
    const TitanReflectNominal *decl = titan_reflect_object(L, object, &view);
    const TitanReflectField *field = titan_reflect_ordinal(L, object, &view, decl, ordinal);
    if (!decl->project) luaL_error(L, "no native projection for this type");
    decl->project(L, object, field ? (lua_Integer)field->logical_index + 1 : ordinal, out);
}

void titan_reflect_construct(lua_State *L, const TitanReflectView *view, lua_Integer tag,
                             TValue *fields, TValue *out) {
    const TitanReflectNominal *decl = titan_reflect_decl(L, view);
    if (!decl->construct ||
        (decl->brand == TITAN_RECORD && (tag != 0 || decl->fields.count != decl->declared_count)) ||
        (decl->brand == TITAN_UNION && (tag < 0 || (lua_Unsigned)tag >= decl->variants.count)) ||
        decl->brand == TITAN_INTERFACE)
        luaL_error(L, "invalid reflected construction");
    decl->construct(L, view->module, tag, fields, out);
}

static TValue titan_capture_value(lua_State *L, int capture_base) {
    int count = lua_gettop(L);
    if (!capture_base || capture_base > count || capture_base < -count)
        luaL_error(L, "closure transfer is missing captures");
    return lua_totvalue(L, capture_base);
}

static void titan_check_receiver(lua_State *L, Udata *module, int slot,
                                 const TValue *receiver, TitanModuleSymbols resolver) {
    const TitanModuleData *data = (const TitanModuleData *)getudatamem(module);
    if (resolver != data->symbols || slot < 0 || slot >= module->nuvalue ||
        !ttistable(&module->uv[slot].uv) || !ttisfulluserdata(receiver) ||
        uvalue(receiver)->metatable != hvalue(&module->uv[slot].uv))
        luaL_error(L, "invalid Titan bound receiver or owner");
}

void titan_transfer_project_bound(lua_State *L, CClosure *fn, lua_CFunction coercive,
                                   const TitanStringConst *key, void *native,
                                   lua_CFunction strict, int expected_mt_slot,
                                   TitanModuleSymbols resolver) {
    const TitanTransferEntry *entry = titan_transfer_entry(L, fn);
    if (entry->capture_count != 1 || entry->coercive != coercive || !coercive ||
        entry->native != native || entry->strict != strict || entry->callable_key != key)
        luaL_error(L, "invalid Titan bound method");
    titan_check_receiver(L, uvalue(&fn->upvalue[0]), expected_mt_slot, &fn->upvalue[4], resolver);
    luaL_checkstack(L, 1, "projecting bound receiver");
    lua_pushtvalue(L, fn->upvalue[4]);
}

void titan_transfer_restore_bound(lua_State *L, Udata *module, int capture_base,
                                   lua_CFunction coercive, const TitanStringConst *key,
                                   void *native, lua_CFunction strict, int expected_mt_slot,
                                   TitanModuleSymbols resolver) {
    Udata *guard = titan_callable_owner(L, module, 1);
    const TitanTransferEntry *entry = titan_callable_row(L, guard, native);
    if (entry->capture_count != 1 || entry->coercive != coercive || !coercive ||
        entry->strict != strict || entry->callable_key != key)
        luaL_error(L, "invalid Titan bound method");
    TValue receiver = titan_capture_value(L, capture_base);
    titan_check_receiver(L, module, expected_mt_slot, &receiver, resolver);
    luaL_checkstack(L, 1, "restoring bound receiver");
    CClosure *fn = luaF_newCclosure(L, 6);
    fn->f = coercive;
    setuvalue(L, &fn->upvalue[0], module);
    setpvalue(&fn->upvalue[1], (void *)key);
    setpvalue(&fn->upvalue[2], native);
    setpvalue(&fn->upvalue[3], TITAN_BRAND);
    setobj2n(L, &fn->upvalue[4], &receiver);
    setfvalue(&fn->upvalue[5], strict);
    lua_assert(iswhite(fn));
    setclCvalue(L, s2v(L->top.p), fn);
    L->top.p++;
    luaC_checkGC(L);
}
#endif

void titan_transfer_project_empty(lua_State *L, CClosure *fn,
                                  lua_CFunction coercive) {
#ifdef TITAN_BUILD_ABI3
  (void)titan_transfer_entry(L, fn);
#endif
  if (fn->nupvalues != 5 || fn->f != coercive)
    luaL_error(L, "closure does not match its transfer entry");
}

void titan_transfer_restore_empty(lua_State *L, Udata *mod,
                                  lua_CFunction coercive, const void *tag,
                                  void *native, lua_CFunction strict) {
#ifdef TITAN_BUILD_ABI3
  Udata *guard = titan_callable_owner(L, mod, 1);
  const TitanTransferEntry *entry = titan_callable_row(L, guard, native);
  if (entry->capture_count != 0 || entry->coercive != coercive ||
      entry->strict != strict || entry->callable_key != tag)
    luaL_error(L, "invalid Titan empty closure");
  luaL_checkstack(L, 1, "restoring empty closure");
#endif
  CClosure *closure = luaF_newCclosure(L, 5);
  closure->f = coercive;
  setuvalue(L, &closure->upvalue[0], mod);
  setpvalue(&closure->upvalue[1], (void *)tag);
  setpvalue(&closure->upvalue[2], native);
  setpvalue(&closure->upvalue[3], TITAN_BRAND);
  setfvalue(&closure->upvalue[4], strict);
  setclCvalue(L, s2v(L->top.p), closure);
  L->top.p++;
  lua_assert(iswhite(closure));
  luaC_checkGC(L);
}

void titan_transfer_project_adapter(lua_State *L, CClosure *fn) {
#ifdef TITAN_BUILD_ABI3
  if (titan_transfer_entry(L, fn)->coercive)
    luaL_error(L, "invalid adjusted closure capture");
  luaL_checkstack(L, 1, "projecting adjusted closure");
#else
  if (fn->nupvalues < 6)
    luaL_error(L, "invalid adjusted closure capture");
#endif
  lua_pushtvalue(L, fn->upvalue[fn->nupvalues - 2]);
}

void titan_transfer_restore_adapter(lua_State *L, Udata *mod, int capture_base,
                                    const void *source_tag,
                                    const void *target_tag, void *native,
                                    lua_CFunction strict) {
#ifdef TITAN_BUILD_ABI3
  TValue source_value = titan_capture_value(L, capture_base);
  CClosure *source;
  if (source_tag) source = titan_checked_callable(L, &source_value, source_tag);
  else {
    if (!ttisCclosure(&source_value)) luaL_error(L, "expected a Titan callable");
    source = clCvalue(&source_value);
    (void)titan_callable_entry(L, source, 1);
  }
  Udata *guard = titan_callable_owner(L, mod, 1);
  const TitanTransferEntry *entry = titan_callable_row(L, guard, native);
  if (source->nupvalues >= MAXUPVAL || entry->coercive ||
      entry->strict != strict || entry->callable_key != target_tag)
    luaL_error(L, "invalid target for transferred adjustment");
  luaL_checkstack(L, 1, "restoring adjusted closure");
#else
  capture_base = lua_absindex(L, capture_base);
  TValue source_value = lua_totvalue(L, capture_base);
  CClosure *source = ttisCclosure(&source_value)
      ? clCvalue(&source_value) : NULL;
  if (source == NULL || source->nupvalues < 5 ||
      source->nupvalues >= MAXUPVAL ||
      !ttislightuserdata(&source->upvalue[1]) ||
      !ttislightuserdata(&source->upvalue[3]) ||
      pvalue(&source->upvalue[3]) != TITAN_BRAND ||
      pvalue(&source->upvalue[1]) != source_tag) {
    luaL_error(L, "invalid source closure for transferred adjustment");
  }
#endif
  unsigned count = source->nupvalues;
  CClosure *closure = luaF_newCclosure(L, (int)(count + 1));
  closure->f = source->f;
  for (unsigned i = 0; i < count - 1; ++i)
    setobj2n(L, &closure->upvalue[i], &source->upvalue[i]);
  setuvalue(L, &closure->upvalue[0], mod);
  setpvalue(&closure->upvalue[1], (void *)target_tag);
  setpvalue(&closure->upvalue[2], native);
  setclCvalue(L, &closure->upvalue[count - 1], source);
  setfvalue(&closure->upvalue[count], strict);
  lua_assert(iswhite(closure));
  setclCvalue(L, s2v(L->top.p), closure);
  L->top.p++;
  luaC_checkGC(L);
}

UValue *titan_init_string_pool(lua_State *L, Udata *mod, int slot,
                               const TitanStringConst *consts, size_t count) {
  if (TITAN_UNLIKELY(slot < 0 || count == 0 || count > 0xFFFFu))
    luaL_error(L, "string pool size out of range");
  luaD_checkstack(L, 1);
  if (L->ci->top.p < L->top.p + 1)
    L->ci->top.p = L->top.p + 1;
  Udata *pool = luaS_newudata(L, 0, (unsigned short)count);
  setuvalue(L, s2v(L->top.p), pool);
  L->top.p++;
  for (size_t i = 0; i < count; i++) {
    TString *ts = luaS_newlstr(L, consts[i].data, consts[i].len);
    setsvalue(L, &pool->uv[i].uv, ts);
    luaC_barrierback(L, obj2gco(pool), &pool->uv[i].uv);
  }
  setuvalue(L, &mod->uv[slot].uv, pool);
  luaC_barrierback(L, obj2gco(mod), &mod->uv[slot].uv);
  L->top.p--;
  return pool->uv;
}

Udata *titan_new_nominal_udata(lua_State *L, size_t size, int nuv,
                               Table *metatable, ptrdiff_t base_off,
                               int slot_depth, int union_tag) {
  lua_assert(nuv >= 0 && nuv <= USHRT_MAX);
  Udata *u = luaS_newudata(L, size, (unsigned short)nuv);
  setuvalue(L, s2v(restorestack(L, base_off) + slot_depth), u);
  u->metatable = metatable;
  if (size > 0)
    memset(getudatamem(u), 0, size);
  if (union_tag >= 0) {
    unsigned int tag = (unsigned int)union_tag;
    lua_assert(size >= sizeof(tag));
    memcpy(getudatamem(u), &tag, sizeof(tag));
  }
  return u;
}

/* ======================================================================== */
/* State scopes                                                              */
/* ======================================================================== */

/* Implementation notes: doc/implementation/foreign-functions.md#state-scopes
**
** One domain per Lua state, a full userdata in the registry under a constant
** light-userdata key, so every provider image of the state finds the same
** record through L. It owns a fixed pool of publication records and a pool of
** callback threads. Nothing in the domain, and nothing in thread-local
** storage, ever points into C-stack storage: a publication whose frame dies
** without its cleanup leaves at worst a record that the liveness test below
** reports dead, and a dead record never authorizes an adoption. */

#include "minicoro.h"
#if defined(__linux__) && !defined(TITAN_TARGET_BROWSER)
#include <sys/random.h>
#endif
#if defined(__wasm__)
int getentropy(void *buffer, size_t length);
#endif

#define TITAN_SCOPE_DOMAIN_KEY ((void *)(uintptr_t)UINT64_C(0x5d2f8c1b93e4a7d6))
#define TITAN_SCOPE_RECORDS 64
#define TITAN_SCOPE_MAX_DEPTH 16
/* Free slots kept on the next callback thread by every publish, so an
** ordinary adoption never grows it. Correctness never depends on it: an
** adoption that cannot reserve its exact frame is refused. */
#define TITAN_SCOPE_RESERVE (4 * LUA_MINSTACK)
/* lfunc.c MAXDELTA: the largest delta between to-be-closed entries. */
#define TITAN_SCOPE_TBC_MAXDELTA USHRT_MAX
/* Domain user values: the guard, the coroutine probe key, the debug _HOOKKEY,
** the callback threads, and the publishing thread of each live record. */
#define TITAN_SCOPE_UV_GUARD 0
#define TITAN_SCOPE_UV_KEY 1
#define TITAN_SCOPE_UV_HOOKKEY 2
#define TITAN_SCOPE_UV_CALLBACK 3
#define TITAN_SCOPE_UV_RECORD (TITAN_SCOPE_UV_CALLBACK + TITAN_SCOPE_MAX_DEPTH)
#define TITAN_SCOPE_NUV (TITAN_SCOPE_UV_RECORD + TITAN_SCOPE_RECORDS)

typedef struct titan_scope_record {
  lua_Integer publication;           /* 0 = free; else the id in marker slot g+1 */
  struct titan_scope_domain *domain;
  lua_State *L;                      /* publishing thread, anchored while live */
  Udata *mod;                        /* publishing module instance */
  const void *owner;                 /* the publishing module's thread anchor */
  ptrdiff_t slot_rel;                /* savestack offset of slot g */
  uintptr_t stack_key;               /* an address on the publishing C stack */
} titan_scope_record;

typedef struct titan_adopt_slot {
  lua_State *thread;
  uintptr_t key;                     /* the active invoker frame; 0 when idle */
  lua_State *publisher;              /* the adopted record's thread while active */
} titan_adopt_slot;

typedef struct titan_scope_domain {
  uint64_t id;                       /* OS entropy, never 0 */
  lua_Integer next_publication;      /* shared by every image; never wraps */
  uint32_t capabilities;             /* TITAN_SWITCH_CAP_NO_YIELD_V1 */
  int claimed;                       /* 1 once installed as the registry's sole domain */
  int live;                          /* records with publication != 0 */
  int adopt_depth;                   /* active adoptions */
  int cb_prepared;                   /* prepared prefix of callback[0..MAX_DEPTH) */
  int refusals;                      /* validation fault injection (unused when __OPTIMIZE__) */
  int faults;                        /* validation fault injection (unused when __OPTIMIZE__) */
  Udata *self;
  Udata *guard;
  TString *coroutine_key;            /* interned "Titan module titan.coroutine" */
  TString *hook_key;                 /* interned "_HOOKKEY" (ldblib.c) */
  struct mco_runtime *switch_runtime; /* titan.coroutine's runtime, when enabled */
  titan_adopt_slot callback[TITAN_SCOPE_MAX_DEPTH];
  titan_scope_record record[TITAN_SCOPE_RECORDS];
} titan_scope_domain;

/* Real hardware stack address of the current frame, even when ASan
** detect_stack_use_after_return relocates address-taken locals to a fake stack. */
static uintptr_t titan_c_stack_key(void) {
#if defined(__GNUC__) || defined(__clang__)
  return (uintptr_t)__builtin_frame_address(0);
#else
  volatile int probe = 0;
  return (uintptr_t)&probe;
#endif
}

/* 64 bits from the operating system's random source; 0 on failure. */
static int titan_entropy64(uint64_t *out) {
#if defined(_WIN32)
  unsigned int high, low;
  if (rand_s(&high) != 0 || rand_s(&low) != 0) return 0;
  *out = ((uint64_t)high << 32) | (uint64_t)low;
  return 1;
#elif defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || \
      defined(__NetBSD__)
  arc4random_buf(out, sizeof(*out));
  return 1;
#elif defined(__wasm__)
  return getentropy(out, sizeof(*out)) == 0;
#else
  size_t got = 0;
  FILE *source;
#if defined(__linux__)
  while (got < sizeof(*out)) {
    ssize_t n = getrandom((char *)out + got, sizeof(*out) - got, 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      break;
    }
    got += (size_t)n;
  }
  if (got == sizeof(*out)) return 1;
  got = 0;
#endif
  source = fopen("/dev/urandom", "rb");
  if (source == NULL) return 0;
  got = fread(out, 1, sizeof(*out), source);
  fclose(source);
  return got == sizeof(*out);
#endif
}

#if !defined(__OPTIMIZE__)
/* Best-effort validation diagnostic (per-image 64-entry ring): remembers
** address ranges of claimed domains collected in this image and aborts if a
** presented token names one before dereferencing it. Not a global or complete
** stale-state detector across images or beyond 64 evictions; production relies
** on the authentic-token + live-state contract. */
#define TITAN_SCOPE_CHECK_DOMAINS 1
#define TITAN_SCOPE_DEAD_DOMAINS 64
static struct { uintptr_t low, high; } titan_scope_dead[TITAN_SCOPE_DEAD_DOMAINS];
static unsigned titan_scope_dead_next;
static char titan_scope_dead_lock;

static void titan_scope_dead_acquire(void) {
  while (__atomic_test_and_set(&titan_scope_dead_lock, __ATOMIC_ACQUIRE)) {}
}

static void titan_scope_dead_release(void) {
  __atomic_clear(&titan_scope_dead_lock, __ATOMIC_RELEASE);
}

static void titan_scope_domain_seen(const titan_scope_domain *d) {
  int i;
  titan_scope_dead_acquire();
  for (i = 0; i < TITAN_SCOPE_DEAD_DOMAINS; i++) {
    if (titan_scope_dead[i].low < (uintptr_t)(d + 1) &&
        (uintptr_t)d < titan_scope_dead[i].high) {
      titan_scope_dead[i].low = 0;
      titan_scope_dead[i].high = 0;
    }
  }
  titan_scope_dead_release();
}

static void titan_scope_domains_check(uintptr_t address) {
  int i, dead = 0;
  titan_scope_dead_acquire();
  for (i = 0; i < TITAN_SCOPE_DEAD_DOMAINS && !dead; i++)
    dead = titan_scope_dead[i].low <= address &&
           address < titan_scope_dead[i].high;
  titan_scope_dead_release();
  if (dead) {
    fprintf(stderr, "Titan: a state scope token outlived its Lua state\n");
    abort();
  }
}

static int titan_scope_domain_gc(lua_State *L) {
  const titan_scope_domain *d =
      (const titan_scope_domain *)lua_touserdata(L, 1);
  if (!d->claimed) return 0;
  titan_scope_dead_acquire();
  titan_scope_dead[titan_scope_dead_next].low = (uintptr_t)d;
  titan_scope_dead[titan_scope_dead_next].high = (uintptr_t)(d + 1);
  titan_scope_dead_next = (titan_scope_dead_next + 1) % TITAN_SCOPE_DEAD_DOMAINS;
  titan_scope_dead_release();
  return 0;
}
#endif

static titan_scope_domain *titan_scope_domain_peek(lua_State *L) {
  TValue key, value;
  lu_byte tag;
  setpvalue(&key, TITAN_SCOPE_DOMAIN_KEY);
  tag = luaH_get(hvalue(&G(L)->l_registry), &key, &value);
  if (tagisempty(tag) || !ttisfulluserdata(&value)) return NULL;
  return (titan_scope_domain *)getudatamem(uvalue(&value));
}

static void titan_scope_set_uvalue(lua_State *L, titan_scope_domain *d,
                                   int index, lua_State *thread) {
  TValue *slot = &d->self->uv[index].uv;
  if (thread == NULL) {
    setnilvalue(slot);
  } else {
    setthvalue(L, slot, thread);
    luaC_barrierback(L, obj2gco(d->self), slot);
  }
}

static int titan_scope_guard_close(lua_State *L);

static titan_scope_domain *titan_scope_domain_open(lua_State *L) {
  titan_scope_domain *d = titan_scope_domain_peek(L);
  uint64_t id = 0;
  int attempt;
  if (d != NULL) {
#if defined(TITAN_SCOPE_CHECK_DOMAINS)
    titan_scope_domain_seen(d);
#endif
    return d;
  }
  for (attempt = 0; attempt < 4 && id == 0; attempt++) {
    if (!titan_entropy64(&id)) id = 0;
  }
  if (id == 0) luaL_error(L, "cannot obtain entropy for this Lua state's state scopes");
  luaL_checkstack(L, 5, "opening the state scope domain");
  d = (titan_scope_domain *)lua_newuserdatauv(L, sizeof(*d), TITAN_SCOPE_NUV);
  memset(d, 0, sizeof(*d));
  d->id = id;
  d->self = uvalue(s2v(L->top.p - 1));
  lua_newuserdatauv(L, 1, 0);
  lua_createtable(L, 0, 2);
  lua_pushcfunction(L, titan_scope_guard_close);
  lua_setfield(L, -2, "__close");
  lua_pushliteral(L, "titan state scope guard");
  lua_setfield(L, -2, "__metatable");
  lua_setmetatable(L, -2);
  d->guard = uvalue(s2v(L->top.p - 1));
  lua_setiuservalue(L, -2, TITAN_SCOPE_UV_GUARD + 1);
  /* Interned short strings kept alive via user values for allocation-free
  ** registry lookups during publish and adopt. */
  lua_pushliteral(L, "Titan module titan.coroutine");
  d->coroutine_key = tsvalue(s2v(L->top.p - 1));
  lua_setiuservalue(L, -2, TITAN_SCOPE_UV_KEY + 1);
  lua_pushliteral(L, "_HOOKKEY");
  d->hook_key = tsvalue(s2v(L->top.p - 1));
  lua_setiuservalue(L, -2, TITAN_SCOPE_UV_HOOKKEY + 1);
#if defined(TITAN_SCOPE_CHECK_DOMAINS)
  lua_createtable(L, 0, 1);
  lua_pushcfunction(L, titan_scope_domain_gc);
  lua_setfield(L, -2, "__gc");
  lua_setmetatable(L, -2);
#endif
  /* Re-check after all callful/GC-capable setup: a finalizer may have won
  ** first and installed the canonical domain. Never overwrite it. */
  {
    titan_scope_domain *winner = titan_scope_domain_peek(L);
    if (winner != NULL) {
      lua_pop(L, 1);
#if defined(TITAN_SCOPE_CHECK_DOMAINS)
      titan_scope_domain_seen(winner);
#endif
      return winner;
    }
  }
  d->claimed = 1;
#if defined(TITAN_SCOPE_CHECK_DOMAINS)
  titan_scope_domain_seen(d);
#endif
  lua_rawsetp(L, LUA_REGISTRYINDEX, TITAN_SCOPE_DOMAIN_KEY);
  return d;
}

/* An old titan.coroutine (before 0.6.5) does not keep the running-stack
** bounds, so it could suspend a stack that holds a publication or an
** adoption. Such a stack exists only after that module initialized in this
** state; the raw registry probe below neither allocates nor uses the stack. */
static int titan_scope_switch_ok(lua_State *L, titan_scope_domain *d) {
  TValue value;
  if (d->capabilities & TITAN_SWITCH_CAP_NO_YIELD_V1) return 1;
  return tagisempty(luaH_getshortstr(hvalue(&G(L)->l_registry),
                                     d->coroutine_key, &value));
}

/* A record is live iff its slot g is still an entry of its thread's
** to-be-closed list, holds the guard, and its marker slot holds this
** publication's id. Every exit of the publishing frame pops the entry: the
** statement's retract, Lua's own close of the entry (which pops before it
** dispatches the guard, so a failed dispatch still pops), or a reset of the
** thread. Offsets are compared as integers, so a shrunk stack is never read
** past the entry. Never raises or allocates. */
static int titan_scope_live(const titan_scope_domain *d,
                            const titan_scope_record *r) {
  lua_State *L = r->L;
  StkId tbc = L->tbclist.p;
  ptrdiff_t at = savestack(L, tbc);
  while (at > r->slot_rel) {
    tbc -= tbc->tbclist.delta;
    while (tbc > L->stack.p && tbc->tbclist.delta == 0)
      tbc -= TITAN_SCOPE_TBC_MAXDELTA;
    at = savestack(L, tbc);
  }
  if (at != r->slot_rel || tbc + 1 >= L->top.p) return 0;
  return ttisfulluserdata(s2v(tbc)) && uvalue(s2v(tbc)) == d->guard &&
         ttisinteger(s2v(tbc + 1)) && ivalue(s2v(tbc + 1)) == r->publication;
}

static void titan_scope_reap(titan_scope_domain *d, titan_scope_record *r) {
  r->publication = 0;
  r->L = NULL;
  r->mod = NULL;
  r->owner = NULL;
  titan_scope_set_uvalue(NULL, d, TITAN_SCOPE_UV_RECORD + (int)(r - d->record),
                         NULL);
  d->live--;
}

/* Reap the records of `L` (every record when NULL) that are no longer live. */
static void titan_scope_reap_dead(titan_scope_domain *d, lua_State *L) {
  int i;
  for (i = 0; i < TITAN_SCOPE_RECORDS; i++) {
    titan_scope_record *r = &d->record[i];
    if (r->publication != 0 && (L == NULL || r->L == L) &&
        !titan_scope_live(d, r))
      titan_scope_reap(d, r);
  }
}

/* The guard's __close runs only when Lua itself closes a guard entry (a
** thread reset or an abandoned-coroutine unwind); the entry was popped before
** the call. Reaps only records the liveness test reports dead, so calling it
** again, or early, is harmless. */
static int titan_scope_guard_close(lua_State *L) {
  titan_scope_domain *d = titan_scope_domain_peek(L);
  if (d != NULL) titan_scope_reap_dead(d, L);
  return 0;
}

/* lfunc.c poptbclist (static there). */
static void titan_scope_poptbc(lua_State *L) {
  StkId tbc = L->tbclist.p;
  tbc -= tbc->tbclist.delta;
  while (tbc > L->stack.p && tbc->tbclist.delta == 0)
    tbc -= TITAN_SCOPE_TBC_MAXDELTA;
  L->tbclist.p = tbc;
}

void titan_scope_publish(lua_State *L, Udata *mod, titan_scope *place,
                         const void *owner, ptrdiff_t slot) {
  titan_scope_domain *d;
  titan_scope_record *r = NULL;
  titan_scope_token previous;
  lua_Integer id;
  StkId g;
  int i, index;
  volatile char probe = 0;
  if (place == NULL)
    luaL_error(L, "cannot publish a null state scope");
  /* Phase 1 (callful/GC-capable): open the canonical domain and pre-allocate
  ** the entire callback thread pool before claiming any record or validating
  ** mutable preflight facts, so adopt NEVER allocates or runs GC on r->L. */
  d = titan_scope_domain_open(L);
  for (i = d->cb_prepared; i < TITAN_SCOPE_MAX_DEPTH; i++) {
    lua_State *cb = d->callback[i].thread;
    if (cb == NULL) {
      if (!lua_checkstack(L, 1))
        luaL_error(L, "cannot reserve the Lua stack for a callback thread");
      cb = lua_newthread(L);
      /* A finalizer inside lua_newthread may have initialized this slot. */
      if (d->callback[i].thread == NULL) {
        titan_scope_set_uvalue(L, d, TITAN_SCOPE_UV_CALLBACK + i, cb);
        d->callback[i].thread = cb;
      } else {
        cb = d->callback[i].thread;
      }
      L->top.p--;
    }
    if (cb->ci->next == NULL && luaE_extendCI(cb, 0) == NULL)
      luaD_throw(L, LUA_ERRMEM);
    if (d->cb_prepared == i) d->cb_prepared = i + 1;
  }
  /* Phase 2 (no finalizers / no GC below): validate all mutable state fresh
  ** after every callful step, reserve the active callback stack, and link. */
  if (!titan_scope_switch_ok(L, d))
    luaL_error(L, "state scopes need titan.coroutine 0.6.5 or newer; this "
                  "Lua state loaded an older one");
  previous = place->token;
  if (previous.domain_id == d->id && previous.publication_id != 0 &&
      previous.scope >= (uintptr_t)d->record &&
      previous.scope < (uintptr_t)(d->record + TITAN_SCOPE_RECORDS) &&
      (previous.scope - (uintptr_t)d->record) % sizeof(titan_scope_record) == 0) {
    titan_scope_record *old = (titan_scope_record *)previous.scope;
    if ((uint64_t)old->publication == previous.publication_id &&
        titan_scope_live(d, old))
      luaL_error(L, "state scope is already published");
  }
  for (index = 0; index < 2 && r == NULL; index++) {
    if (index == 1) titan_scope_reap_dead(d, NULL);
    for (i = 0; i < TITAN_SCOPE_RECORDS; i++) {
      if (d->record[i].publication == 0) {
        r = &d->record[i];
        break;
      }
    }
  }
  if (r == NULL || d->adopt_depth >= TITAN_SCOPE_MAX_DEPTH)
    luaL_error(L, "state scope nesting is too deep");
  if (!lua_checkstack(d->callback[d->adopt_depth].thread, TITAN_SCOPE_RESERVE))
    luaL_error(L, "cannot reserve the native callback stack");
  if (d->callback[d->adopt_depth].thread->ci->next == NULL &&
      luaE_extendCI(d->callback[d->adopt_depth].thread, 0) == NULL)
    luaD_throw(L, LUA_ERRMEM);
  if (d->next_publication >= LUA_MAXINTEGER - 1)
    luaL_error(L, "state scope publication ids are exhausted");
  g = restorestack(L, slot);
  if (!(g > L->tbclist.p && g + 1 < L->top.p))
    luaL_error(L, "state scope slot is out of order");
  /* Link: nothing below raises or allocates. */
  id = ++d->next_publication;
  r->publication = id;
  r->domain = d;
  r->L = L;
  r->mod = mod;
  r->owner = owner;
  r->slot_rel = slot;
  r->stack_key = titan_c_stack_key();
  (void)probe;
  titan_scope_set_uvalue(L, d, TITAN_SCOPE_UV_RECORD + (int)(r - d->record), L);
  setuvalue(L, s2v(g), d->guard);
  setivalue(s2v(g + 1), id);
  luaF_newtbcupval(L, g);
  d->live++;
  place->token.scope = (uintptr_t)r;
  place->token.owner = owner;
  place->token.domain_id = d->id;
  place->token.publication_id = (uint64_t)id;
}

void titan_scope_retract(lua_State *L, titan_scope *place,
                         titan_scope_token token) {
  titan_scope_record *r = (titan_scope_record *)token.scope;
  if (place != NULL && place->token.scope == token.scope &&
      place->token.publication_id == token.publication_id) {
    memset(&place->token, 0, sizeof(place->token));
  }
  if (r == NULL || (uint64_t)r->publication != token.publication_id) return;
  L = r->L;
  /* Inner to-be-closed variables were closed by the boundaries they crossed;
  ** an entry Lua already popped (a reset by another thread) stays popped. */
  if (savestack(L, L->tbclist.p) == r->slot_rel) {
    StkId g = restorestack(L, r->slot_rel);
    titan_scope_poptbc(L);
    setnilvalue(s2v(g));
    setnilvalue(s2v(g + 1));
  }
  titan_scope_reap(r->domain, r);
}

void titan_scope_enable_switch(lua_State *L, struct mco_runtime *runtime) {
  titan_scope_domain *d = titan_scope_domain_open(L);
  d->switch_runtime = runtime;
  d->capabilities |= TITAN_SWITCH_CAP_NO_YIELD_V1;
}

/* Whether the stack of `co` holds a live publication or an active adoption.
** Reaps the dead records it meets. */
static int titan_scope_coro_pinned(titan_scope_domain *d, mco_coro *co) {
  uintptr_t low = (uintptr_t)co->stack_base;
  uintptr_t high = low + co->stack_size;
  int i;
  for (i = 0; i < d->adopt_depth; i++) {
    uintptr_t key = d->callback[i].key;
    if (low <= key && key < high) return 1;
  }
  for (i = 0; i < TITAN_SCOPE_RECORDS; i++) {
    titan_scope_record *r = &d->record[i];
    if (r->publication == 0 || r->stack_key < low || r->stack_key >= high)
      continue;
    if (titan_scope_live(d, r)) return 1;
    titan_scope_reap(d, r);
  }
  return 0;
}

int titan_scope_yield_pinned(lua_State *L, const void *tag) {
  titan_scope_domain *d = titan_scope_domain_peek(L);
  mco_coro *co;
  if (d == NULL || d->switch_runtime == NULL ||
      (d->live == 0 && d->adopt_depth == 0))
    return 0;
  /* The coroutines a tagged yield suspends: the running one and each
  ** resumer up to and including the first whose active tag matches
  ** (minicoro's _mco_find_tag_handler, with minicoro.c's comparator). */
  for (co = d->switch_runtime->current_co; co != NULL; co = co->prev_co) {
    if (titan_scope_coro_pinned(d, co)) return 1;
    if (co->active_tag != NULL &&
        luaV_equalobj(NULL, (const TValue *)co->active_tag, (const TValue *)tag))
      break;
  }
  return 0;
}

lua_State *titan_adopt_root(lua_State *L) {
  titan_scope_domain *d = titan_scope_domain_peek(L);
  int i;
  if (d == NULL) return L;
  /* An active callback thread at depth i adopted a publication made at a
  ** shallower depth or on a thread that is no callback thread. */
  for (i = d->adopt_depth - 1; i >= 0; i--)
    if (d->callback[i].thread == L) L = d->callback[i].publisher;
  return L;
}

/* The function of the callback thread's C frame: never called. */
static int titan_adopt_marker(lua_State *L) {
  (void)L;
  return 0;
}

/* True iff `thread` currently has a Lua debug.sethook entry in _HOOKKEY.
** Pure table lookup: never allocates or invokes metamethods. */
static int titan_thread_has_lua_hook(lua_State *L, const titan_scope_domain *d,
                                     lua_State *thread) {
  TValue ht, k, v;
  lu_byte tag;
  if (d->hook_key == NULL) return 0;
  tag = luaH_getshortstr(hvalue(&G(L)->l_registry), d->hook_key, &ht);
  if (tagisempty(tag) || !ttistable(&ht)) return 0;
  setthvalue(L, &k, thread);
  tag = luaH_get(hvalue(&ht), &k, &v);
  return !tagisempty(tag);
}

/* Clear any Lua debug.sethook binding left on pooled callback thread `cb`.
** Uses luaH_pset with nil: overwrites only an existing slot, never allocates. */
static void titan_clear_thread_lua_hook(lua_State *cb,
                                        const titan_scope_domain *d) {
  TValue ht, k, nilv;
  lu_byte tag;
  if (d->hook_key == NULL) return;
  tag = luaH_getshortstr(hvalue(&G(cb)->l_registry), d->hook_key, &ht);
  if (tagisempty(tag) || !ttistable(&ht)) return;
  setthvalue(cb, &k, cb);
  setnilvalue(&nilv);
  luaH_pset(hvalue(&ht), &k, &nilv);
}

/* Fault injection for validation builds. The shared domain layout and the
** exported entry points stay identical across optimization profiles so
** separately compiled images never disagree on offsets or link symbols;
** optimized builds make the hooks no-ops and return 0. */
void titan_scope_test_refuse(lua_State *L, int count) {
#if !defined(__OPTIMIZE__)
  titan_scope_domain_open(L)->refusals = count;
#else
  (void)L; (void)count;
#endif
}

void titan_scope_test_fault(lua_State *L, int count) {
#if !defined(__OPTIMIZE__)
  titan_scope_domain_open(L)->faults = count;
#else
  (void)L; (void)count;
#endif
}

int titan_scope_test_take_fault(lua_State *L) {
#if !defined(__OPTIMIZE__)
  titan_scope_domain *d = titan_scope_domain_peek(L);
  if (d == NULL || d->faults <= 0) return 0;
  d->faults--;
  return 1;
#else
  (void)L;
  return 0;
#endif
}

lua_State *titan_adopt_enter(titan_scope_token token, const void *owner,
                             int reserve, titan_adopt_frame *frame) {
  titan_scope_record *r;
  titan_scope_domain *d;
  lua_State *cb;
  CallInfo *ci;
  unsigned int caller_ccalls;
  /* By-value checks first: a token of another OS thread or module image is
  ** refused before any shared state is read. */
  if (token.scope == 0 || token.owner != owner || token.publication_id == 0)
    return NULL;
#if defined(TITAN_SCOPE_CHECK_DOMAINS)
  titan_scope_domains_check(token.scope);
#endif
  r = (titan_scope_record *)token.scope;
  if ((uint64_t)r->publication != token.publication_id) return NULL;
  d = r->domain;
  if (d->id != token.domain_id) return NULL;
#if !defined(__OPTIMIZE__)
  if (d->refusals > 0) {
    d->refusals--;
    return NULL;
  }
#endif
  /* Checks, with no mutation and zero GC/allocation on the blocked publisher:
  ** a refusal leaves nothing to undo. */
  if (!titan_scope_live(d, r)) {
    titan_scope_reap(d, r);
    return NULL;
  }
  if (!titan_scope_switch_ok(r->L, d) ||
      d->adopt_depth >= TITAN_SCOPE_MAX_DEPTH)
    return NULL;
  cb = d->callback[d->adopt_depth].thread;
  if (cb == NULL) return NULL;
  if (cb->ci != &cb->base_ci || cb->top.p != cb->stack.p + 1 ||
      cb->errorJmp != NULL || cb->status != LUA_OK)
    return NULL;
  /* Track C-call budget across both the publishing thread and any active outer
  ** callback thread when nested under intervening Lua/C frames. */
  caller_ccalls = getCcalls(r->L);
  if (d->adopt_depth > 0) {
    unsigned int active_ccalls =
        getCcalls(d->callback[d->adopt_depth - 1].thread);
    if (active_ccalls > caller_ccalls) caller_ccalls = active_ccalls;
  }
  if (caller_ccalls + 1 >= LUAI_MAXCCALLS) return NULL;
  if (!lua_checkstack(cb, reserve + 2)) return NULL;
  if (cb->ci->next == NULL && luaE_extendCI(cb, 0) == NULL) return NULL;
  /* Save: these, and nothing else of the frame, change before the invoker's
  ** setjmp. */
  frame->thread = cb;
  frame->mod = r->mod;
  frame->domain = d;
  frame->depth = d->adopt_depth;
  frame->saved_nccalls = cb->nCcalls;
  frame->saved_errfunc = cb->errfunc;
  frame->saved_allowhook = cb->allowhook;
  frame->base_nccalls = caller_ccalls + 1;
  frame->lj.status = LUA_OK;
  frame->lj.previous = NULL;
  /* Commit: cannot fail. The callback thread gets Titan's error handler and a
  ** C frame above its base CallInfo, so another thread sees it as "normal"
  ** (it can neither resume nor close it), and the frame's boundary as its
  ** outermost one. */
  setfvalue(s2v(cb->top.p), errorhandler);
  cb->top.p++;
  setfvalue(s2v(cb->top.p), titan_adopt_marker);
  cb->top.p++;
  cb->errfunc = savestack(cb, cb->top.p - 2);
  ci = cb->ci->next;
  ci->func.p = cb->top.p - 1;
  ci->top.p = cb->top.p + LUA_MINSTACK;
  ci->u.c.k = NULL;
  ci->callstatus = CIST_C;
  cb->ci = ci;
  cb->errorJmp = &frame->lj;
  cb->nCcalls = frame->base_nccalls;
  incnny(cb);
  /* Inherit native C hooks (e.g. profilers/tracers installed via lua_sethook),
  ** but do not blindly mirror Lua's debug.sethook C wrapper (hookf looks up
  ** _HOOKKEY[cb] keyed by the running thread). */
  if (r->L->hook != NULL && !titan_thread_has_lua_hook(r->L, d, r->L)) {
    cb->hook = r->L->hook;
    cb->hookmask = r->L->hookmask;
    cb->basehookcount = r->L->basehookcount;
    cb->hookcount = cb->basehookcount;
    cb->allowhook = r->L->allowhook;
  } else {
    cb->hook = NULL;
    cb->hookmask = 0;
    cb->basehookcount = 0;
    cb->hookcount = 0;
    cb->allowhook = 1;
  }
  d->callback[frame->depth].key = titan_c_stack_key();
  d->callback[frame->depth].publisher = r->L;
  d->adopt_depth++;
  return cb;
}

static void titan_adopt_finish(titan_adopt_frame *frame) {
  lua_State *cb = frame->thread;
  titan_scope_domain *d = frame->domain;
  cb->errorJmp = NULL;
  cb->ci = &cb->base_ci;
  cb->top.p = cb->stack.p + 1;
  cb->errfunc = frame->saved_errfunc;
  cb->nCcalls = frame->saved_nccalls;
  cb->hook = NULL;
  cb->hookmask = 0;
  cb->basehookcount = 0;
  cb->hookcount = 0;
  cb->allowhook = frame->saved_allowhook;
  titan_clear_thread_lua_hook(cb, d);
  d->callback[frame->depth].key = 0;
  d->callback[frame->depth].publisher = NULL;
  d->adopt_depth--;
}
void titan_adopt_leave(titan_adopt_frame *frame) {
  titan_adopt_finish(frame);
}

void titan_adopt_abort(titan_adopt_frame *frame) {
  lua_State *cb = frame->thread;
  TStatus status;
  /* Closers run with the publisher's C-call budget and hooks allowed, under
  ** no boundary of the dead frames. A self-close already reset the thread:
  ** a second reset closes nothing. */
  cb->errorJmp = NULL;
  cb->nCcalls = frame->base_nccalls;
  cb->allowhook = frame->saved_allowhook;
  status = luaE_resetthread(cb, LUA_OK);
  if (status != LUA_OK) titan_unwind_report(cb, status);
  titan_unwind_clear_trace(cb);
  titan_adopt_finish(frame);
}

#ifdef TITAN_BUILD_ABI3
void titan_scope_unpublish(lua_State *L, titan_scope *place, const titan_scope_token *snapshot) {
  titan_scope_retract(L, place, *snapshot);
}

/* The raw parent, including its C captures, is outside the returns-twice
** frame. Only frame.lj.status is written by a throw. Enter has already
** installed the callback's jump link: setjmp must precede any user code. */
TITAN_NOINLINE int titan_adopt_invoke(const titan_scope_token *snapshot,
    const void *owner, int reserve, titan_adopt_body body, void *env) {
  titan_adopt_frame frame;
  if (reserve < LUA_MINSTACK || reserve > INT_MAX - 2)
    return TITAN_ADOPT_REFUSED;
  lua_State *cb = titan_adopt_enter(*snapshot, owner, reserve, &frame);
  if (cb == NULL) return TITAN_ADOPT_REFUSED;
  if (TITAN_SETJMP(frame.lj.b) == 0) {
    int disposition = body(cb, frame.mod, NULL, env);
    titan_adopt_leave(&frame);
    return disposition;
  }
  titan_adopt_abort(&frame);
  return TITAN_ADOPT_FAULT;
}
#endif
