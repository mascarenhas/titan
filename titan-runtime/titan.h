#ifndef TITAN_H
#define TITAN_H

#include <float.h>
#include <errno.h>
#include <math.h>
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(__wasm__)
#include <llimits.h>
#include <lobject.h>
#include <lstring.h>
#include <ltable.h>
#include <luaconf.h>
#include <lvm.h>
#else
#include "llimits.h"
#include "lobject.h"
#include "lstring.h"
#include "ltable.h"
#include "luaconf.h"
#include "lvm.h"
#endif

/*
** Small trusted Lua-internal value bridges live with their FFI declarations.
** Includes shared macros and inline functions between the C FFI and the Titan
** runtime
*/
#include "titan/ffi.h"
#include "transfer.h"

/*
** ===========================================================================
** VENDORED FROM Lua 5.5.1 src/ldo.c lines 61-109 (keep VERBATIM; re-sync on
** every Lua upgrade). The struct must stay byte-compatible with the linked
** liblua.a: lstate.h only forward-declares `struct lua_longjmp`, so providing
** the full definition here is conflict-free, and the generated module C uses it
** to install an inline setjmp boundary for catch/finally without calling into
** Lua's (private) luaD_rawrunprotected with a thunk.
**
** Titan generates C and builds Lua with longjmp (the `make lua` build), so the
** C++-exception arm of the upstream ladder is intentionally OUT OF SCOPE here:
** we only vendor the _setjmp/setjmp arms and add a statement-form TITAN_SETJMP
** selected by the SAME #ifdef ladder.
** ===========================================================================
*/

/* Implementation notes: doc/implementation/error-handling.md#code-generator-overview */
/* --- BEGIN verbatim from lua-5.5.1/src/ldo.c:61-65 --- */

/* chained list of long jump buffers */
typedef struct lua_longjmp {
  struct lua_longjmp *previous;
  jmp_buf b;
  volatile TStatus status; /* error code */
} lua_longjmp;

/* --- END verbatim --- */

/*
** Statement-form setjmp selector, mirroring the upstream LUAI_THROW/LUAI_TRY
** #ifdef ladder (lua-5.5.1/src/ldo.c:74-107) but expressed as a value usable in
** an `if (TITAN_SETJMP(buf) == 0) { ... }` boundary (the upstream LUAI_TRY is
** function-form and takes a Pfunc; we cannot use it for inline straight-line
* C).
** The same selection (_setjmp on POSIX, setjmp otherwise) keeps the buffer
** read/written by the same routine the linked liblua.a uses for LUAI_THROW.
*/
#if defined(LUA_USE_POSIX)
#define TITAN_SETJMP(buf) _setjmp(buf)
#else
#define TITAN_SETJMP(buf) setjmp(buf)
#endif

/* Thread-local storage under C99: the per-thread state scope anchor of each
** generated module that publishes or adopts (see titan/scope.h). A Wasm
** module without shared memory has one thread per instance. */
#if defined(_MSC_VER)
#define TITAN_THREAD_LOCAL __declspec(thread)
#elif defined(__wasm__) && !defined(__wasm_atomics__)
#define TITAN_THREAD_LOCAL
#else
#define TITAN_THREAD_LOCAL __thread
#endif

/*
** Abandoned-coroutine unwinding. Generated code initializes the status of a
** finally-bearing boundary to TITAN_STATUS_FINALLY instead of LUA_OK; Lua only
** ever writes a status from luaD_throw immediately before jumping, so the
** marker survives until the boundary exits or titan_unwind lands there with
** TITAN_STATUS_UNWIND. The coroutine entry floor carries TITAN_STATUS_FLOOR
** and records the real bounds of its minicoro stack. None of these values is
** a Lua status (0..6, or -1 for C++ exceptions).
*/
/* Implementation notes: doc/implementation/coroutines.md#unwinding-an-abandoned-coroutine */
#define TITAN_STATUS_FINALLY ((TStatus)0x54)
#define TITAN_STATUS_UNWIND ((TStatus)0x55)
#define TITAN_STATUS_FLOOR ((TStatus)0x56)

/* Outlined protection. The calling frame owns env and every recoverable
** home; body may suspend but neither it nor env may escape. No Lua call
** frame is pushed. Returns LUA_OK, a Lua error status, or TITAN_STATUS_UNWIND
** (only when cleanup is nonzero). The caller rebases and publishes mutable
** address-exposed roots, including nil, before any collecting recovery. */
typedef void (*titan_protected_body)(lua_State *L, void *env);
TITAN_RUNTIME_FUNC TITAN_NOINLINE int titan_protect(lua_State *L,
    titan_protected_body body, void *env, int cleanup);
/* Run an allocating step of a raise with every collection off: until a landing
** republishes its roots, a collectable value may live only in C storage. The
** caller throws a returned error status, whose object is on top. */
TITAN_RUNTIME_FUNC TITAN_COLD int titan_uncollected(lua_State *L,
    titan_protected_body body, void *env);
/* For an ordinary error, close at the entry top, protecting a pending
** cleanup against abandonment during __close. Returns the possibly
** replaced error status, or TITAN_STATUS_UNWIND. On that jump republish
** roots and discard the trace before titan_unwind_close. */
TITAN_RUNTIME_FUNC TITAN_COLD int titan_protect_close(lua_State *L,
    ptrdiff_t level, int status, int cleanup);
/* All offsets are savestack bytes. The two distinct output slots below
** level and the three interned strings must be rooted before entry.
** No allocation. On abandonment during close, clear only the dropped trace
** and pin; the remaining open Lua frames still need their stack slots. */
TITAN_RUNTIME_FUNC TITAN_COLD void titan_protect_snapshot(lua_State *L,
    ptrdiff_t level, int status, ptrdiff_t error_slot, ptrdiff_t trace_slot,
    TString *trace_key, TString *pin_key, TString *empty_trace);

/* The jump paired with TITAN_SETJMP, mirroring LUAI_THROW's selection: it must
** not restore a signal mask that TITAN_SETJMP did not save. glibc declares
** _longjmp only for __USE_MISC/__USE_XOPEN, unlike _setjmp, so a strict-ISO
** compile of this header cannot name it. There longjmp is the same routine
** (glibc aliases longjmp, _longjmp and siglongjmp), and it restores a mask
** only when the buffer recorded one, which _setjmp never does. Other POSIX C
** libraries (macOS, BSDs, musl) declare _setjmp and _longjmp together. */
#if defined(LUA_USE_POSIX) && !defined(__GLIBC__)
#define TITAN_LONGJMP(buf) _longjmp(buf, 1)
#else
#define TITAN_LONGJMP(buf) longjmp(buf, 1)
#endif

#ifndef TITAN_COROUTINE_STACK_SIZE
#define TITAN_COROUTINE_STACK_SIZE (2 * 1024 * 1024)
#endif

/* The bottom boundary of a Titan coroutine's Lua thread. `lj` is the first
** member, so the boundary pointer is also the record pointer. The bounds are
** integer addresses of the real coroutine stack, never of this object.
** `unwinding` is set by the walker before it lands on any boundary of the
** thread, so the floor still knows the coroutine is being abandoned when a
** cleanup's self-close (luaD_throwbaselevel) jumps here past every guard. */
typedef struct titan_unwind_floor {
  lua_longjmp lj;
  uintptr_t stack_low;
  uintptr_t stack_high;
  volatile int unwinding;
} titan_unwind_floor;

/* Close every to-be-closed variable at or above `level` (a savestack offset)
** with no error value, reporting and dropping each error; never raises. */
TITAN_RUNTIME_FUNC TITAN_COLD void titan_unwind_close(lua_State *L, ptrdiff_t level);
/* Report the error of `status`, whose object is on top of the stack for a
** runtime error, as one "error in coroutine cleanup (...)" warning and drop
** it; never raises. */
TITAN_RUNTIME_FUNC TITAN_COLD void titan_unwind_report(lua_State *L, TStatus status);
/* Clear the registry trace and pin of an error that an unwind dropped, as a
** catch recovery does; never raises. */
TITAN_RUNTIME_FUNC TITAN_COLD void titan_unwind_clear_trace(lua_State *L);
/* An error escaped a finally body that runs during an unwind: unlink the
** guard, restore the boundary state, report the error, close the Lua frames
** above `level` and continue the unwind. Never returns. */
TITAN_RUNTIME_FUNC TITAN_COLD l_noret titan_unwind_guard_failed(lua_State *L,
    lua_longjmp *guard, l_uint32 oldnC, CallInfo *oldci, lu_byte oldah,
    ptrdiff_t olderrfunc, ptrdiff_t level);

/* The boundary of one adoption. A never-inlined invoker owns it and is
** the only function that calls setjmp for the adoption: the foreign
** function's own locals (the block's C captures and its outcome) live in a
** frame without setjmp. titan_adopt_enter writes every field before the
** invoker's setjmp and nothing but `lj.status` changes until the matching
** longjmp, so titan_adopt_abort reads only determinate values. `lj` is the
** outermost boundary of the callback thread: its `previous` is NULL, so a
** self-close of the callback thread (luaD_throwbaselevel) lands here too.
** Implementation notes: doc/implementation/foreign-functions.md#state-scopes */
typedef struct titan_adopt_frame {
  lua_longjmp lj;
  lua_State *thread;                 /* the callback thread running the block */
  Udata *mod;                        /* the publishing module instance */
  struct titan_scope_domain *domain;
  int depth;                         /* index of `thread` in the domain's pool */
  l_uint32 saved_nccalls;            /* the idle thread's values, put back on exit */
  ptrdiff_t saved_errfunc;
  lu_byte saved_allowhook;
  l_uint32 base_nccalls;             /* C-call budget the closers of an abort run with */
} titan_adopt_frame;

/* Validate a token against this module's per-thread anchor and enter the
** adoption: return the callback thread to run the block on, or NULL for a
** refusal, after which nothing observable has changed. Never raises: its
** only allocations (a non-raising reservation of the callback thread, and a
** callback thread for a nesting depth no publish prepared) run protected,
** and their failure is a refusal. */
TITAN_RUNTIME_FUNC lua_State *titan_adopt_enter(titan_scope_token token,
    const void *owner, int reserve, titan_adopt_frame *frame);
/* Leave an adoption whose block completed or returned. */
TITAN_RUNTIME_FUNC void titan_adopt_leave(titan_adopt_frame *frame);
/* Leave an adoption that ended in a jump to its boundary: an error past the
** block's catch, or a self-close of the callback thread. Closes what is still
** open on the thread, drops any error, and leaves the thread idle. */
TITAN_RUNTIME_FUNC void titan_adopt_abort(titan_adopt_frame *frame);

#ifdef TITAN_BUILD_ABI3
/* Pass a pointer to the caller's immutable publication snapshot, not an
** unclassified C aggregate by value. The private env contains by-reference
** C captures and any typed return destination. Body returns DONE or RETURN;
** only RETURN authorizes reading the destination. Nothing escapes the call. */
typedef int (*titan_adopt_body)(lua_State *, Udata *, CClosure *, void *);
TITAN_RUNTIME_FUNC TITAN_NOINLINE int titan_adopt_invoke(const titan_scope_token *snapshot,
    const void *owner, int reserve, titan_adopt_body body, void *env);
TITAN_RUNTIME_FUNC void titan_scope_unpublish(lua_State *L, titan_scope *place,
    const titan_scope_token *snapshot);
#endif

/* TITAN_ABI_VERSION is the monotonic compiled-module compatibility integer,
   encoded as a canonical decimal string in module metadata. TITAN_VERSION is
   the compiler and standard-library semantic version.
   TITAN_LIBRARY_VERSION is its major/minor component and owns installed
   library paths plus the versioned TITAN_PATH override. */
/* Implementation notes: doc/implementation/codegen-overview.md#compiled-module-abi */
#ifndef TITAN_BUILD_ABI3
#define TITAN_ABI_VERSION "2"
#define TITAN_VERSION "0.6.7"
#define TITAN_LIBRARY_VERSION "0.6"
#define TITAN_LIBRARY_VERSION_SUFFIX "_0_6"
#else
#define TITAN_ABI_VERSION "3"
#define TITAN_VERSION "0.7.2"
#define TITAN_LIBRARY_VERSION "0.7"
#define TITAN_LIBRARY_VERSION_SUFFIX "_0_7"
#endif
#define TITAN_PATH_VAR "TITAN_PATH"
#define TITAN_PATH_SEP "/"
/* Registry string: this Lua state's effective Titan path, a `;`-separated
** list of provider directories. titan_path.c computes it on the first lookup;
** a string an application stores here first is used as-is (no `;;` or `!`
** expansion and no SDK fallback). */
#define TITAN_PATH_KEY "ec10e486-d8fd-11e7-87f4-e7e9581a929c"
#define TITAN_LIBS_KEY "ecfc9174-d8fd-11e7-8be2-abbaa3ded45f"
/* Legacy ABI-2 per-state backtrace_state * slot. New images never store a
** titan_bt_cache here; instead each per-state titan_bt_cache userdata roots
** the exact non-nil legacy-slot value it saw in uservalue slot 1 (initially
** arming LUA_TBOOLEAN(true) when nil) so both directions of mixed ABI-2
** invalidation work across every legal legacy slot transition without
** ping-pong (XP-1). */
#define TITAN_BT_STATE_KEY "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c"
/* Versioned v2 refcounted shared holder slot (disjoint from legacy slot).
** Each registry userdata has 1 uservalue slot (expected legacy token) and
** receives a fresh 1-entry metatable bound to shared->cache_gc so no escaping
** finalizer ever dispatches into an unpinned image (XP-2). */
#define TITAN_BT_SHARED_KEY "a222927d-0e7b-4f7a-93d9-1a6ce7111a5c:v2"

#if !defined(TITAN_TARGET_BROWSER)
typedef struct titan_bt_snapshot {
    void *state;
    uint64_t generation;
    struct titan_bt_snapshot *next;
} titan_bt_snapshot;

typedef struct titan_bt_perm_image {
    void *handle;
    uintptr_t base;
} titan_bt_perm_image;

/* Shared across a Lua state and independent states / worker threads spawned via
** lua.new() when backed by an OS-pinned owner image. Both `create_state` and
** `cache_gc` reside in that same owner image. Refcounted so the final lua_close
** frees the holder, snapshot wrappers, and permanent-image list cleanly under
** LeakSanitizer. */
typedef struct titan_bt_shared {
    titan_bt_snapshot *current;
    uint64_t generation;
    void *(*create_state)(void);
    lua_CFunction cache_gc;
    uintptr_t owner_base;
    size_t refs;
    int init_lock;
    int perm_lock;
    int pinned;
    titan_bt_snapshot *snapshots;
    titan_bt_perm_image *perm_images;
    size_t perm_count;
    size_t perm_cap;
} titan_bt_shared;

typedef struct titan_bt_cache {
    titan_bt_shared *shared;
} titan_bt_cache;

static inline void titan_bt_spin_lock(int *lock) {
    while (__atomic_exchange_n(lock, 1, __ATOMIC_ACQUIRE) != 0) {
    }
}

static inline void titan_bt_spin_unlock(int *lock) {
    __atomic_store_n(lock, 0, __ATOMIC_RELEASE);
}

static inline void titan_bt_shared_retain(titan_bt_shared *shared) {
    if (shared != NULL) {
        __atomic_fetch_add(&shared->refs, (size_t)1, __ATOMIC_RELAXED);
    }
}

static inline void titan_bt_shared_release(titan_bt_shared *shared) {
    if (shared != NULL &&
            __atomic_fetch_sub(&shared->refs, (size_t)1, __ATOMIC_ACQ_REL) == 1) {
        titan_bt_snapshot *snap = shared->snapshots;
        while (snap != NULL) {
            titan_bt_snapshot *next = snap->next;
            free(snap);
            snap = next;
        }
        free(shared->perm_images);
        free(shared);
    }
}

/* Record a permanent provider image in `shared` without invalidating; returns 1
** if the handle or base was already known in this shared family, 0 if new. */
static inline int titan_bt_perm_add_locked(titan_bt_shared *shared,
                                           void *handle, uintptr_t base) {
    size_t i;
    for (i = 0; i < shared->perm_count; i++) {
        if ((handle != NULL && shared->perm_images[i].handle == handle) ||
                (base != 0 && shared->perm_images[i].base == base)) {
            if (shared->perm_images[i].handle == NULL && handle != NULL)
                shared->perm_images[i].handle = handle;
            if (shared->perm_images[i].base == 0 && base != 0)
                shared->perm_images[i].base = base;
            return 1;
        }
    }
    if (shared->perm_count == shared->perm_cap) {
        size_t new_cap = shared->perm_cap ? shared->perm_cap * 2 : 8;
        titan_bt_perm_image *grown = (titan_bt_perm_image *)realloc(
            shared->perm_images, new_cap * sizeof(titan_bt_perm_image));
        if (grown != NULL) {
            shared->perm_images = grown;
            shared->perm_cap = new_cap;
        }
    }
    if (shared->perm_count < shared->perm_cap) {
        shared->perm_images[shared->perm_count].handle = handle;
        shared->perm_images[shared->perm_count].base = base;
        shared->perm_count++;
    }
    return 0;
}

/* Non-allocating check: returns 1 iff registry[TITAN_BT_STATE_KEY] is non-nil
** and rawequal to the expected legacy token rooted in cache_idx's uv[1].
** Requires 2 free stack slots; never allocates, collects, or throws (XP-1/6). */
static inline int titan_bt_legacy_matches(lua_State *L, int cache_idx,
                                          int state_key_idx) {
    int cur_type, exp_type, eq;
    lua_pushvalue(L, state_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    cur_type = lua_type(L, -1);
    exp_type = lua_getiuservalue(L, cache_idx, 1);
    eq = (cur_type != LUA_TNIL && exp_type != LUA_TNONE &&
          exp_type != LUA_TNIL && lua_rawequal(L, -2, -1));
    lua_pop(L, 2);
    return eq;
}

/* Invalidate any legacy ABI-2 userdata currently stored at TITAN_BT_STATE_KEY
** without disturbing all-v2 states or erasing a pending old-ABI-2 mismatch.
** Fast no-op when registry[TITAN_BT_STATE_KEY] is not LUA_TUSERDATA.
** When it IS LUA_TUSERDATA, the key already exists in LUA_REGISTRYINDEX, so
** updating it in place (to true or nil) never rehashes, allocates, or throws.
** Requires 4 free stack slots (XP-1 / XP-6). */
static inline void titan_bt_invalidate_legacy_if_userdata(lua_State *L,
                                                          int state_key_idx,
                                                          int shared_key_idx) {
    int cur_idx, cache_idx;
    lua_pushvalue(L, state_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) != LUA_TUSERDATA) {
        lua_pop(L, 1);
        return;
    }
    cur_idx = lua_gettop(L);
    lua_pushvalue(L, shared_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    cache_idx = lua_gettop(L);
    if (lua_type(L, cache_idx) == LUA_TUSERDATA &&
            lua_rawlen(L, cache_idx) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, cache_idx);
        if (cache->shared != NULL) {
            int matched = (lua_getiuservalue(L, cache_idx, 1) == LUA_TUSERDATA &&
                           lua_rawequal(L, cur_idx, -1));
            lua_pop(L, 1);
            if (matched) {
                /* Matched legacy userdata: overwrite with boolean true and sync
                ** uv[1] = true so old readers rebuild while v2 stays attached. */
                lua_pushvalue(L, state_key_idx);
                lua_pushboolean(L, 1);
                lua_rawset(L, LUA_REGISTRYINDEX);
                lua_pushboolean(L, 1);
                lua_setiuservalue(L, cache_idx, 1);
                lua_pop(L, 2);
                return;
            }
        }
    }
    /* Absent v2 cache or diverged legacy userdata: clear to nil so old readers
    ** rebuild AND any v2 cache keeps its mismatch against uv[1]. */
    lua_pushvalue(L, state_key_idx);
    lua_pushnil(L);
    lua_rawset(L, LUA_REGISTRYINDEX);
    lua_pop(L, 2);
}

/* Notify this state's shared family that a permanent provider image was opened
** through loadlib or the Titan searcher. Invalidates any legacy ABI-2 userdata
** without clobbering pending clears or refilled mismatches (XP-1), pre-pushes
** registry string keys before borrowing `shared` (XP-6), records the permanent
** image in the v2 holder, and invalidates the shared snapshot ONLY when this
** image was not already known to the family (XP-3/5). */
static inline void titan_bt_on_permanent_load(lua_State *L, void *handle,
                                              uintptr_t base) {
    int top = lua_gettop(L);
    int state_key_idx, shared_key_idx;
    titan_bt_shared *shared = NULL;
    if (!lua_checkstack(L, 6)) return;

    lua_pushliteral(L, TITAN_BT_STATE_KEY);
    state_key_idx = top + 1;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    shared_key_idx = top + 2;

    titan_bt_invalidate_legacy_if_userdata(L, state_key_idx, shared_key_idx);

    lua_pushvalue(L, shared_key_idx);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) == LUA_TUSERDATA &&
            lua_rawlen(L, -1) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, -1);
        shared = cache->shared;
    }
    lua_settop(L, top);
    if (shared == NULL) return;

    titan_bt_spin_lock(&shared->perm_lock);
    if (!titan_bt_perm_add_locked(shared, handle, base)) {
        __atomic_fetch_add(&shared->generation, (uint64_t)1, __ATOMIC_SEQ_CST);
        __atomic_store_n(&shared->current, (titan_bt_snapshot *)NULL,
                         __ATOMIC_SEQ_CST);
    }
    titan_bt_spin_unlock(&shared->perm_lock);
}

/* Attach an OS image base address to a permanent handle already recorded in
** this state's shared family (never invalidates; used by the Unix Titan
** searcher once a symbol address is resolved). */
static inline void titan_bt_record_permanent_base(lua_State *L, void *handle,
                                                  uintptr_t base) {
    int top = lua_gettop(L);
    titan_bt_shared *shared = NULL;
    if (handle == NULL || base == 0 || !lua_checkstack(L, 2)) return;
    lua_pushliteral(L, TITAN_BT_SHARED_KEY);
    lua_rawget(L, LUA_REGISTRYINDEX);
    if (lua_type(L, -1) == LUA_TUSERDATA &&
            lua_rawlen(L, -1) == sizeof(titan_bt_cache)) {
        titan_bt_cache *cache = (titan_bt_cache *)lua_touserdata(L, -1);
        shared = cache->shared;
    }
    lua_settop(L, top);
    if (shared == NULL) return;
    titan_bt_spin_lock(&shared->perm_lock);
    {
        size_t i;
        for (i = 0; i < shared->perm_count; i++) {
            if (shared->perm_images[i].handle == handle) {
                shared->perm_images[i].base = base;
                break;
            }
        }
    }
    titan_bt_spin_unlock(&shared->perm_lock);
}
#endif

/* Registry sub-table mapping a native Titan C symbol name (the mangled name the
** coder emits for a function/method/static/anonymous native entry) -> the
** qualified Titan source name to display in a trace ("<module>.<func>",
** "<module>.<record>:<method>", "<module>.<record>.<static>", or "anonymous
** function at <file>.titan:<linedefined>"). Each module's _init lazily creates
** the sub-table (multiple modules contribute) and populates it for every native
** function it generates. errorhandler looks each native frame's DWARF symbol up
** here and shows the qualified name when found, falling back to the raw symbol.
** A runtime/_init addition only: it does not by itself change the compiled
** module ABI. */
#define TITAN_NAMES_KEY "a7c4e2f0-1d6b-4e3a-9c5f-8b2d7e0a4f16"
#ifdef TITAN_TARGET_BROWSER
/* Light C-function keys, registered before browser module initialization. */
#define TITAN_ENTRIES_KEY "0c6fbc42-27b4-497f-a6f3-3c9e1f4d7b20"
#endif

#define TITAN_LUAINTEGER_NBITS cast_int(sizeof(lua_Integer) * CHAR_BIT)

/*
** Dense Titan Arrays use an ordinary Lua Table as their exact/native backing
** object, but reserve its hash key 0 for the canonical Lua-visible proxy.
** Keep this limit textually aligned with Lua 5.5's private MAXASIZE formula:
** every positive Array index must fit in the table's array part, with no hash
** fallback.
*/
#define TITAN_ARRAY_METATABLE "Titan array metatable"
#define TITAN_CONST_ARRAY_METATABLE "Titan const array metatable"
#define TITAN_ARRAY_MAX_CAPACITY                                               \
  (((1u << (l_numbits(int) - 1)) < (MAX_SIZET / (sizeof(Value) + 1)))          \
       ? (1u << (l_numbits(int) - 1))                                          \
       : cast_uint(MAX_SIZET / (sizeof(Value) + 1)))

/*
** One copied entry in an Interface wrapper's opaque payload. Generated code
** converts concrete native method pointers to this storage type and back
** through titan_cast_func; the payload never contains data pointers.
*/
typedef void (*TitanInterfaceMethod)(void);

#ifdef TITAN_BUILD_ABI3
typedef void (*TitanInterfaceFactory)(lua_State *, Udata *emitter,
                                      Udata *concrete, TValue *out);
/* Register during init, emitter rooted at -1. Both dynamic and direct
** conversion use the same erased metatable pair. Method ordinals are
** zero-based. A predicate does not allocate or invoke a factory. */
TITAN_RUNTIME_FUNC void titan_interface_witness(
    lua_State *L, Udata *emitter, Table *concrete_mt, Table *interface_mt,
    int fields, int methods, const TitanInterfaceMethod *entries,
    TitanInterfaceFactory create);
TITAN_RUNTIME_FUNC TitanInterfaceMethod titan_interface_method(
    lua_State *L, Udata *wrapper, Table *expected_mt, int fields, int methods,
    int ordinal);
/* Keep source rooted across conversion. The factory writes a caller-owned
** snapshot outside the Lua stack; publish it before any subsequent poll. */
TITAN_RUNTIME_FUNC int titan_interface_coerce(
    lua_State *L, const TValue *source, Table *expected_mt, int test_only,
    TValue *out);
#endif

/* Implementation notes: doc/implementation/variadic-parameters.md#seven-titanvarg-structs-one-per-ctype */
/* Variadic-parameter descriptors. One per `ctype` so `args` has the exact
** element pointer type. `n_args` is the TOTAL backing count; `start` is NOT a
** struct field — it travels as a separate `int _start` native parameter, so a
** callee's logical view is `args[start .. n_args-1]` and forwarding never
** mutates a shared descriptor. Static call sites point these descriptors at
** typed C-stack arrays; runtime-sized forwarding points them at anchored
** userdata storage. */
typedef struct {
  lu_byte n_args;
  lua_Integer *args;
} TitanVargInteger;
typedef struct {
  lu_byte n_args;
  lua_Number *args;
} TitanVargFloat;
typedef struct {
  lu_byte n_args;
  int *args;
} TitanVargBoolean;
typedef struct {
  lu_byte n_args;
  TString **args;
} TitanVargString;
typedef struct {
  lu_byte n_args;
  Table **args;
} TitanVargArrayOrMap;
typedef struct {
  lu_byte n_args;
  TValue *args;
} TitanVargValue;
typedef struct {
  lu_byte n_args;
  Udata **args;
} TitanVargNominal;
/* The `lu_byte` count is an intentional cap that keeps the struct small and
** bounds static sizing; runtime counts (forwarding/merge, the generic entry)
** are checked against this and raise a clean Titan error when exceeded. */
#define TITAN_VARARG_MAX 200

/* The module state object is a Udata (was a CClosure): push it as a full
   userdata value. Used to seed a function/method/metamethod closure's
   upvalue[0] with the module, and to put the module on the stack. */
#define titan_pushmodule(L, c)                                                 \
  {                                                                            \
    setuvalue(L, s2v(L->top.p), (c));                                          \
    L->top.p++;                                                                \
  }

/*
** Lua 5.5 removed setbvalue (booleans carry no payload; truth lives in
** the tag). This sets a boolean TValue from a C int.
*/
#define titan_setbvalue(obj, x)                                                \
  do {                                                                         \
    if (x) {                                                                   \
      setbtvalue(obj);                                                         \
    } else {                                                                   \
      setbfvalue(obj);                                                         \
    }                                                                          \
  } while (0)

/* Whether a lua_Integer converts to lua_Number with no rounding — replicated
** from lvm.c (l_intfitsf lives only in the .c file). NBM = float mantissa bits.
* */
#define TITAN_NBM (l_floatatt(MANT_DIG))
#if ((((LUA_MAXINTEGER >> (TITAN_NBM / 4)) >> (TITAN_NBM / 4)) >>              \
      (TITAN_NBM / 4)) >>                                                      \
     (TITAN_NBM - (3 * (TITAN_NBM / 4)))) > 0
#define TITAN_MAXINTFITSF ((lua_Unsigned)1 << TITAN_NBM)
#define titan_intfitsf(i)                                                      \
  ((TITAN_MAXINTFITSF + l_castS2U(i)) <= (2 * TITAN_MAXINTFITSF))
#else
#define titan_intfitsf(i) 1
#endif

/* i < f  (mirrors LTintfloat): i < f  <=>  i < ceil(f) when i doesn't fit a
 * float */
static l_inline int titan_lt_intfloat(lua_Integer i, lua_Number f) {
  if (titan_intfitsf(i))
    return luai_numlt(cast_num(i), f);
  else {
    lua_Integer fi;
    lua_Number ff = l_floor(f);
    if (ff != f)
      ff += 1; /* F2Iceil */
    if (lua_numbertointeger(ff, &fi))
      return i < fi;
    else
      return f > 0; /* f beyond integer range */
  }
}
/* i <= f  (LEintfloat): i <= floor(f) */
static l_inline int titan_le_intfloat(lua_Integer i, lua_Number f) {
  if (titan_intfitsf(i))
    return luai_numle(cast_num(i), f);
  else {
    lua_Integer fi;
    lua_Number ff = l_floor(f); /* F2Ifloor */
    if (lua_numbertointeger(ff, &fi))
      return i <= fi;
    else
      return f > 0;
  }
}
/* f < i  (LTfloatint): floor(f) < i */
static l_inline int titan_lt_floatint(lua_Number f, lua_Integer i) {
  if (titan_intfitsf(i))
    return luai_numlt(f, cast_num(i));
  else {
    lua_Integer fi;
    lua_Number ff = l_floor(f); /* F2Ifloor */
    if (lua_numbertointeger(ff, &fi))
      return fi < i;
    else
      return f < 0;
  }
}
/* f <= i  (LEfloatint): ceil(f) <= i */
static l_inline int titan_le_floatint(lua_Number f, lua_Integer i) {
  if (titan_intfitsf(i))
    return luai_numle(f, cast_num(i));
  else {
    lua_Integer fi;
    lua_Number ff = l_floor(f);
    if (ff != f)
      ff += 1; /* F2Iceil */
    if (lua_numbertointeger(ff, &fi))
      return fi <= i;
    else
      return f < 0;
  }
}
/* i == f  (luaV_equalobj int/float case, F2Ieq): equal iff f is integral,
** in range, and equals i. */
static l_inline int titan_eq_intfloat(lua_Integer i, lua_Number f) {
  lua_Integer fi;
  lua_Number ff = l_floor(f);
  if (ff != f)
    return 0; /* non-integral */
  if (!lua_numbertointeger(ff, &fi))
    return 0; /* out of range */
  return i == fi;
}

inline static TString *_integer2str(lua_State *L, lua_Integer i) {
  char _cvtbuff[LUA_N2SBUFFSZ];
  size_t len;
  len = (size_t)lua_integer2str(_cvtbuff, sizeof(_cvtbuff), i);
  return luaS_newlstr(L, _cvtbuff, len);
}

inline static TString *_float2str(lua_State *L, lua_Number f) {
  char _cvtbuff[LUA_N2SBUFFSZ];
  TValue _v;
  unsigned len;
  setfltvalue(&_v, f);
  len = luaO_tostringbuff(&_v, _cvtbuff);
  return luaS_newlstr(L, _cvtbuff, len);
}

/* Open the first occupied `<dir>/<file>` in this state's effective Titan path
** (then its lazy SDK fallback) lazily and globally; raises when it is absent
** or cannot be opened. Implemented in titan_path.c. */
TITAN_RUNTIME_FUNC void *loadlib(lua_State *L, const char *file);
TITAN_RUNTIME_FUNC void *loadsym(lua_State *L, void *lib, const char *sym);
typedef struct TitanModuleProvider {
  void *handle;
  TitanModuleSymbols symbols;
} TitanModuleProvider;

/* Immutable image-local catalog and archive anchors, published only in the
** launcher's state. Each entry has either a native resolver or a provider
** path relative to the runtime Titan search path. */
typedef struct TitanLinkedModule {
  const char *name;
  TitanModuleSymbols symbols;
  const char *provider;
} TitanLinkedModule;

typedef struct TitanLinkedModules {
  const TitanLinkedModule *begin;
  const TitanLinkedModule *end;
} TitanLinkedModules;

#define TITAN_LINKED_MODULES_KEY "Titan linked module providers"

/* Prefer initialized state, a matching native preload descriptor, and the
** launcher's private linked-module set, in that order, before opening a
** fallback image. A NULL file permits only the initialized canonical lookup;
** an empty file disables the caller's fallback. Native ABI 3 imports with an
** empty file check the caller's own dynamic image for a co-linked provider
** before falling back to the installed Titan package searcher when either no
** launcher catalog is present or the caller lives in a dynamic DSO distinct
** from both the main executable and the catalog entry owner. All successful
** lookups and checks preserve the Lua stack. */
TITAN_RUNTIME_FUNC TitanModuleProvider titan_module_provider(lua_State *L,
    const char *module, const char *file);
TITAN_RUNTIME_FUNC void *titan_module_symbol(lua_State *L,
    TitanModuleProvider provider, const char *sym);
TITAN_RUNTIME_FUNC void titan_check_module_abi(lua_State *L,
    TitanModuleProvider provider, const char *sym, const char *file);
TITAN_RUNTIME_FUNC int titan_path_push_canonical_module(lua_State *L,
    const char *name, size_t length);
#ifndef TITAN_BUILD_ABI3
TITAN_RUNTIME_FUNC void titan_check_module_compatibility(lua_State *L,
    TitanModuleProvider provider, const char *sym, const char *file,
    const char *verifier, size_t verifier_size);
#endif
/* Check one resolved ABI marker (`<m>_abi` on Unix, the plain-C
** `<m>_abi_value` query on Windows); raises unless it reports
** TITAN_ABI_VERSION. Implemented in titan_path.c. */
TITAN_RUNTIME_FUNC void titan_check_abi_entry(lua_State *L, void *raw,
    const char *sym, const char *file, const char *error);
TITAN_RUNTIME_FUNC void titan_invalidate_backtrace_state(lua_State *L);
TITAN_RUNTIME_FUNC void titan_backtrace_on_open(lua_State *L, const void *opener);
/* Support-module members `_executable_dir`, `_compiler_root`, and
** `_expand_titan_path`, implemented in titan_path.c. */
TITAN_RUNTIME_FUNC int titan_path_lua_executable_dir(lua_State *L);
TITAN_RUNTIME_FUNC int titan_path_lua_compiler_root(lua_State *L);
TITAN_RUNTIME_FUNC int titan_path_lua_expand(lua_State *L);
/* Publish/recover one type-specific canonical pointer. The candidate is an
** opaque identity key and is never dereferenced. The helper preserves the Lua
** stack on success. */
TITAN_RUNTIME_FUNC const char *titan_publish_function_type_tag(lua_State *L,
                                                      const char *registry_key,
                                                      const char *candidate);

/*
** Dense Array runtime. A backing Table has no metatable, uses only its array
** part (with slot 0 reserved for the canonical Udata proxy and slots 1..N
** for elements), an empty hash part (nhsize = 0), and stores its logical
** length in lenhint. Mutable proxy uservalue 2 carries the generated
** type-directed Lua writer CClosure; const proxy uservalue 2 is nil.
*/
TITAN_RUNTIME_FUNC void titan_array_metatables(lua_State *L, Table **mutable_out,
                                      Table **const_out);
/* Read the already-initialized canonical pair without changing L->top. */
TITAN_RUNTIME_FUNC void titan_array_cached_metatables(lua_State *L, Table **mutable_out,
                                             Table **const_out);
TITAN_RUNTIME_FUNC Table *titan_array_metatable(lua_State *L);
static l_inline Table *titan_const_array_metatable(lua_State *L) {
  Table *mutable_metatable;
  Table *const_metatable;
  titan_array_metatables(L, &mutable_metatable, &const_metatable);
  cast_void(mutable_metatable);
  return const_metatable;
}

static l_inline lua_Unsigned titan_array_length(const Table *backing) {
  return *lenhint(backing);
}

static l_inline void titan_array_set_length(Table *backing,
                                            lua_Unsigned length) {
  *lenhint(backing) = cast_uint(length);
}

/* Implementation notes: doc/implementation/dense-arrays.md#structural-validation */
static l_inline Udata *titan_array_require_proxy(Table *backing) {
  lua_assert(backing != NULL && backing->asize > 0);
  lua_assert(*getArrTag(backing, 0) == ctb(LUA_VUSERDATA));
  return gco2u(getArrVal(backing, 0)->gc);
}

static l_inline Udata *titan_array_try_proxy(Table *backing, Table *metatable) {
  if (TITAN_LIKELY(backing->asize > 0)) {
    TValue value;
    arr2obj(backing, 0, &value);
    if (TITAN_LIKELY(ttisfulluserdata(&value))) {
      Udata *maybe_proxy = uvalue(&value);
      if (TITAN_LIKELY(maybe_proxy->metatable == metatable)) {
#ifdef TITAN_BUILD_ABI3
        if (!metatable || maybe_proxy->len != 0 || maybe_proxy->nuvalue != 2 ||
            !ttistable(&maybe_proxy->uv[0].uv) || hvalue(&maybe_proxy->uv[0].uv) != backing)
          return NULL;
#endif
        return maybe_proxy;
      }
    }
  }
  return NULL;
}

/* Reject a null/collapsed tag pair before testing either exact identity. */
static l_inline Udata *titan_array_try_proxy_either(Table *backing,
                                                    Table *mutable_metatable,
                                                    Table *const_metatable) {
  Udata *proxy;
  if (mutable_metatable == NULL || const_metatable == NULL ||
      mutable_metatable == const_metatable)
    return NULL;
  proxy = titan_array_try_proxy(backing, mutable_metatable);
  return proxy != NULL ? proxy
                       : titan_array_try_proxy(backing, const_metatable);
}

static l_inline Table *titan_array_try_backing(const TValue *value,
                                               Table *metatable) {
  if (ttisfulluserdata(value)) {
    Udata *maybe_proxy = uvalue(value);
    if (TITAN_LIKELY(maybe_proxy->metatable == metatable)) {
#ifdef TITAN_BUILD_ABI3
      if (!metatable || maybe_proxy->len != 0 || maybe_proxy->nuvalue != 2 ||
          !ttistable(&maybe_proxy->uv[0].uv))
        return NULL;
      Table *backing = hvalue(&maybe_proxy->uv[0].uv);
      if (!backing->asize || *getArrTag(backing, 0) != ctb(LUA_VUSERDATA) ||
          gco2u(getArrVal(backing, 0)->gc) != maybe_proxy)
        return NULL;
#endif
      return hvalue(&maybe_proxy->uv[0].uv);
    }
  }
  return NULL;
}

static l_inline Table *titan_array_try_backing_either(const TValue *value,
                                                      Table *mutable_metatable,
                                                      Table *const_metatable) {
  if (mutable_metatable == NULL || const_metatable == NULL ||
      mutable_metatable == const_metatable)
    return NULL;
  if (ttisfulluserdata(value)) {
    Udata *maybe_proxy = uvalue(value);
    if (TITAN_LIKELY(maybe_proxy->metatable == mutable_metatable ||
                     maybe_proxy->metatable == const_metatable)) {
#ifdef TITAN_BUILD_ABI3
      return titan_array_try_backing(value, maybe_proxy->metatable);
#else
      return hvalue(&maybe_proxy->uv[0].uv);
#endif
    }
  }
  return NULL;
}

static l_inline Table *titan_array_require_backing(const TValue *value) {
  lua_assert(ttisfulluserdata(value));
  return hvalue(&uvalue(value)->uv[0].uv);
}

TITAN_RUNTIME_FUNC Table *titan_array_new_impl(lua_State *L, Table *metatable,
                                      lua_Unsigned capacity,
                                      const TValue *writer, int mutable,
                                      StkId result);

static l_inline Table *titan_array_new(lua_State *L, Table *metatable,
                                       lua_Unsigned capacity,
                                       const TValue *writer, StkId result) {
  return titan_array_new_impl(L, metatable, capacity, writer, 1, result);
}

static l_inline Table *titan_const_array_new(lua_State *L, Table *metatable,
                                             lua_Unsigned capacity,
                                             StkId result) {
  return titan_array_new_impl(L, metatable, capacity, NULL, 0, result);
}

TITAN_RUNTIME_FUNC Table *titan_array_shallow_copy(lua_State *L, Table *source,
                                          Table *mutable_metatable,
                                          Table *const_metatable, StkId result);
TITAN_RUNTIME_FUNC Table *titan_array_freeze(lua_State *L, Table *backing,
                                    Table *mutable_metatable,
                                    Table *const_metatable);
TITAN_RUNTIME_FUNC unsigned titan_array_growth(lua_State *L, lua_Unsigned index);
TITAN_RUNTIME_FUNC void titan_array_resize(lua_State *L, Table *backing,
                                  lua_Unsigned capacity);
TITAN_RUNTIME_FUNC lu_byte titan_array_get(Table *backing, lua_Integer index,
                                  TValue *result);
TITAN_RUNTIME_FUNC void titan_array_set_stack(lua_State *L, Table *backing,
                                     lua_Integer index, int value_index);

/* UCRT's printf family narrows long double to double on x86_64. Select the
** MinGW implementations explicitly without changing unrelated stdio policy. */
static l_inline int titan_reflect_format_long_double(char *buffer,
    size_t capacity, long double value) {
#ifdef __MINGW32__
  return __mingw_snprintf(buffer, capacity, "%La", value);
#else
  return snprintf(buffer, capacity, "%La", value);
#endif
}

static l_inline long double titan_reflect_parse_long_double(const char *text,
    char **end) {
#ifdef __MINGW32__
  /* MinGW's ordinary strtold is already an alias to this wide parser. */
  return __mingw_strtold(text, end);
#else
  return strtold(text, end);
#endif
}

/* Reflected native projections own ordinary const Arrays. The generated caller
** keeps every aggregate on the Lua stack until it is installed in its parent. */
static l_inline Table *titan_reflect_projection_array(lua_State *L,
                                                     lua_Unsigned count) {
  if (count > TITAN_ARRAY_MAX_CAPACITY)
    luaL_error(L, "native projection exceeds Titan Array capacity");
  Table *mt = titan_const_array_metatable(L);
  luaL_checkstack(L, 2, "reflection projection stack overflow");
  StkId result = L->top.p++;
  setnilvalue(s2v(result));
  Table *array = titan_const_array_new(L, mt, count, result);
  titan_array_set_length(array, count);
  setuvalue(L, s2v(L->top.p - 1), titan_array_require_proxy(array));
  return array;
}

static l_inline void titan_reflect_projection_put(lua_State *L, Table *array,
                                                  lua_Integer index) {
  TValue value = lua_totvalue(L, -1);
  obj2arr(array, cast_uint(index), &value);
  luaC_barrierback(L, obj2gco(array), &value);
  lua_pop(L, 1);
}

static l_inline Table *titan_reflect_projection_input(lua_State *L,
    const TValue *value, lua_Unsigned arity) {
  Table *mutable_mt, *const_mt;
  titan_array_cached_metatables(L, &mutable_mt, &const_mt);
  Table *array = titan_array_try_backing_either(value, mutable_mt, const_mt);
  if (array == NULL)
    luaL_error(L, "reflected construction requires an Array projection");
  /* Trailing nil positions have no Array length, but still have schema arity. */
  if (titan_array_length(array) > arity)
    luaL_error(L, "reflected construction has too many values");
  return array;
}

static l_inline Table *titan_ensure_metatables_table(lua_State *L) {
  luaL_checkstack(L, 1, "stack overflow creating metatables table");
  lua_getfield(L, LUA_REGISTRYINDEX, TITAN_METATABLES_KEY);
  TValue *v = s2v(L->top.p - 1);
  if (ttisnil(v)) {
    L->top.p--;
    lua_newtable(L);
    v = s2v(L->top.p - 1);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_METATABLES_KEY);
  } else {
    L->top.p--;
  }
  return hvalue(v);
}

/* Cold nominal mismatch diagnostic helper: returns the Titan FQTN from the
** reverse metatable registry (including a NULL metatable key), "userdata" for
** an unknown full userdata, or lua_typename for any other value, without
** pushing onto or popping from the Lua stack. */
TITAN_RUNTIME_FUNC const char *titan_found_type_name(lua_State *L,
                                                     const TValue *v);

/* Shared Lua-stack entry carrier, argument padding, and closure-transfer
** helpers used by generated module C to avoid duplicating boilerplate across
** every wrapper and transfer entry. */
TITAN_RUNTIME_FUNC CClosure *titan_lua_entry_unwrap(lua_State *L,
                                                    CClosure *fn,
                                                    void *native);
static l_inline CClosure *titan_lua_entry_carrier(lua_State *L, void *native) {
  CClosure *fn = clCvalue(s2v(L->ci->func.p));
#ifdef TITAN_BUILD_ABI3
  return titan_lua_entry_unwrap(L, fn, native);
#else
  if (TITAN_UNLIKELY(fn->nupvalues >= 6 &&
                     ttislightuserdata(&fn->upvalue[2]) &&
                     pvalue(&fn->upvalue[2]) != native)) {
    return titan_lua_entry_unwrap(L, fn, native);
  }
  return fn;
#endif
}

TITAN_RUNTIME_FUNC CClosure *titan_strict_entry_carrier(
    lua_State *L, lua_CFunction lua_entry, lua_CFunction strict_entry,
    size_t native_size);
TITAN_RUNTIME_FUNC CClosure *titan_strict_adapter_carrier(
    lua_State *L, void *adapter, lua_CFunction strict_entry,
    size_t native_size);

TITAN_RUNTIME_FUNC void titan_lua_entry_pad_nil(lua_State *L,
                                                ptrdiff_t missing);
static l_inline ptrdiff_t titan_lua_entry_pad_args(lua_State *L,
                                                   ptrdiff_t expected,
                                                   int hidden) {
  ptrdiff_t nargs = L->top.p - L->ci->func.p - 1 - hidden;
  if (TITAN_UNLIKELY(nargs < expected)) {
    titan_lua_entry_pad_nil(L, expected - nargs);
    return expected;
  }
  return nargs;
}

#ifdef TITAN_BUILD_ABI3
/* The closure that an adapter wraps, or NULL for any other closure. */
TITAN_RUNTIME_FUNC CClosure *titan_adapter_origin(lua_State *L, CClosure *fn);
/* Raises unless `boxed` is a Titan closure with this key. Does not allocate on
** success. The upvalues of a Titan closure are trusted. */
TITAN_RUNTIME_FUNC CClosure *titan_checked_callable(
    lua_State *L, const TValue *boxed, const TitanStringConst *key);

/* `expected_mt_slot` is a zero-based metatable UV in the defining module.
** Project pushes just the receiver. Restore takes a Lua stack index and
** pushes the new closure, preserving all caller-owned slots. */
TITAN_RUNTIME_FUNC void titan_transfer_project_bound(
    lua_State *L, CClosure *fn, lua_CFunction coercive,
    const TitanStringConst *key, void *native, lua_CFunction strict,
    int expected_mt_slot, TitanModuleSymbols resolver);
TITAN_RUNTIME_FUNC void titan_transfer_restore_bound(
    lua_State *L, Udata *module, int capture_base, lua_CFunction coercive,
    const TitanStringConst *key, void *native, lua_CFunction strict,
    int expected_mt_slot, TitanModuleSymbols resolver);
#endif

TITAN_RUNTIME_FUNC void titan_transfer_project_empty(lua_State *L,
                                                     CClosure *fn,
                                                     lua_CFunction coercive);
TITAN_RUNTIME_FUNC void titan_transfer_restore_empty(lua_State *L,
                                                     Udata *mod,
                                                     lua_CFunction coercive,
                                                     const void *tag,
                                                     void *native,
                                                     lua_CFunction strict);
TITAN_RUNTIME_FUNC void titan_transfer_project_adapter(lua_State *L,
                                                       CClosure *fn);
TITAN_RUNTIME_FUNC void titan_transfer_restore_adapter(lua_State *L,
                                                       Udata *mod,
                                                       int capture_base,
                                                       const void *source_tag,
                                                       const void *target_tag,
                                                       void *native,
                                                       lua_CFunction strict);

/* Single-owner per-module string-literal pool and compact direct nominal
** construction helpers used by generated native module C. */
TITAN_RUNTIME_FUNC UValue *titan_init_string_pool(
    lua_State *L, Udata *mod, int slot,
    const TitanStringConst *consts, size_t count);

TITAN_RUNTIME_FUNC Udata *titan_new_nominal_udata(
    lua_State *L, size_t size, int nuv, Table *metatable,
    ptrdiff_t base_off, int slot_depth, int union_tag);

#ifdef TITAN_BUILD_ABI3

/* These are target-native, image-lifetime data. Only identifiers and symbol
** names are C strings. ABI and semantic keys may contain zero bytes; neither
** keys nor any other field may point into a compiler metadata section. */
#define TITAN_RUNTIME_FUNCTION 1u
#define TITAN_RUNTIME_VARIABLE 2u
#define TITAN_RUNTIME_RECORD   3u
#define TITAN_RUNTIME_ALIAS    4u
#define TITAN_RUNTIME_RAW      5u
#define TITAN_RUNTIME_UNION    6u
#define TITAN_RUNTIME_INTERFACE 7u
#define TITAN_RUNTIME_CLOSED_COUNT 8u
#define TITAN_RUNTIME_CONST    1u
#define TITAN_RUNTIME_LITERAL  2u
#define TITAN_RUNTIME_NO_SLOT  UINT32_MAX

typedef struct TitanRuntimeType TitanRuntimeType;

typedef struct TitanRuntimeBinder {
  const char *name;
  const TitanRuntimeType *constraint;  /* NULL erases to value */
} TitanRuntimeBinder;

struct TitanRuntimeType {
  uint32_t kind;
  uint32_t qualifier;  /* Array: mutable 0, immutable 1, view 2 */
  const char *name;    /* qualified nominal name */
  size_t argument_count;
  const TitanRuntimeType *const *arguments;
  const TitanRuntimeBinder *binder;  /* parameter identity, not its spelling */
};

typedef struct TitanRuntimeField {
  const char *name;
  const TitanRuntimeType *type;
  uint32_t logical_index;  /* zero-based, including gaps for private fields */
  uint32_t flags;
  void (*access)(lua_State *, Udata *, Udata *, TValue *, int);
} TitanRuntimeField;

typedef struct TitanRuntimeSchema {
  const char *name;
  size_t binder_count;
  const TitanRuntimeBinder *binders;
  size_t declared_field_count;
  size_t field_count;
  const TitanRuntimeField *fields;
  void (*project)(lua_State *, Udata *, lua_Integer, TValue *);
  void (*construct)(lua_State *, Udata *, lua_Integer, TValue *, TValue *);
  const TitanTransferCodec *codec;
} TitanRuntimeSchema;

typedef struct TitanRuntimeMember {
  const char *name;
  TitanStringConst key;
  uint32_t kind;
  uint32_t flags;
  uint32_t slot;  /* changing a public UV slot does not change the key */
  void *native;
  const TitanRuntimeSchema *schema;
  const TitanStringConst *callable_key;  /* structural, without parameter names */
} TitanRuntimeMember;

typedef struct TitanRuntimeModule {
  const char *name;
  TitanStringConst abi_key;
  Udata *(*init)(lua_State *);
  size_t member_count;
  const TitanRuntimeMember *members;  /* sorted by name, then kind */
  size_t schema_count;
  const TitanRuntimeSchema *schemas;  /* sorted by qualified nominal name */
  const TitanTransferModule *transfer;  /* required even without closures */
} TitanRuntimeModule;

typedef struct TitanRuntimeRequirement {
  const char *name;
  TitanStringConst key;
  uint32_t kind;
  uint32_t flags;
  void **raw_binding;  /* image-local, initially NULL; raw functions only */
} TitanRuntimeRequirement;

typedef struct TitanRuntimeImport {
  const char *name;
  const char *file;
  const char *abi_symbol;
  const char *runtime_symbol;
  TitanStringConst abi_key;
  const TitanRuntimeModule *direct;  /* required physical owner, or NULL */
  size_t requirement_count;
  const TitanRuntimeRequirement *requirements;
} TitanRuntimeImport;

TITAN_RUNTIME_FUNC const TitanRuntimeSchema *titan_runtime_schema(
    const TitanRuntimeModule *module, const char *name);
TITAN_RUNTIME_FUNC int titan_runtime_open(lua_State *L,
    const TitanRuntimeModule *module, lua_CFunction opener);
/* A hit returns the canonical state with no stack change. A miss leaves a
** private module root at -1, with a runtime-owned close guard immediately
** below it for callables, reflection or a witness. Keep both slots undisturbed;
** publish consumes the roots. payload_size includes the header. */
TITAN_RUNTIME_FUNC Udata *titan_runtime_begin(lua_State *L,
    const TitanRuntimeModule *view, TitanModuleSymbols resolver,
    size_t payload_size, int nuv, int *fresh);
TITAN_RUNTIME_FUNC Udata *titan_runtime_publish(lua_State *L,
    const TitanRuntimeModule *view, Udata *module);
/* Internal ABI 3 provider lookup carrying the caller's static import address
** for same-DSO co-linked module resolution when no launcher catalog is active. */
TITAN_RUNTIME_FUNC TitanModuleProvider titan_module_provider_at(lua_State *L,
    const char *module, const char *file, const char *abi_symbol,
    const void *caller_addr);
/* The caller owns one per-state binding per requirement. No binding is
** written until election, initialization and all checks have succeeded. */
TITAN_RUNTIME_FUNC Udata *titan_runtime_import_at(lua_State *L,
    const TitanRuntimeImport *edge, const void *caller_addr,
    const TitanRuntimeMember **bindings);
TITAN_RUNTIME_FUNC Udata *titan_runtime_import(lua_State *L,
    const TitanRuntimeImport *edge, const TitanRuntimeMember **bindings);
/* The caller roots table and a boxed key. The same slot holds the raw or
** metamethod result; reload all stack-derived addresses after either call. */
TITAN_RUNTIME_FUNC void titan_map_lookup(lua_State *L, Table *table,
    ptrdiff_t key_slot);
TITAN_RUNTIME_FUNC void titan_gc_poll(lua_State *L);

#endif

#endif
