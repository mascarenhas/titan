#ifndef TITAN_FFI_H
#define TITAN_FFI_H

#if defined(__wasm__)
#include <lauxlib.h>
#include <ldo.h>
#include <lobject.h>
#include <lstate.h>
#include <lgc.h>
#include <lua.h>
#else
#include "lauxlib.h"
#include "ldo.h"
#include "lobject.h"
#include "lstate.h"
#include "lgc.h"
#include "lua.h"
#endif
#include "titan/scope.h"
struct mco_runtime;

/* One stock-Lua profile for the browser launcher and independent states.
** It captures error, the package tables and require when installed, so later
** global replacement cannot break them. Native targets replace nothing. */
#if defined(TITAN_TARGET_BROWSER)
#define TITAN_LUA_BROWSER_PROFILE "local error, loaded, preload, require = error, package.loaded, package.preload, require; os.clock = function() error('os.clock is unavailable on the browser target (no process CPU-time clock)', 0) end; os.exit = function(code) local titan_os = loaded['titan.os']; if not titan_os and preload['titan.os'] then titan_os = require('titan.os') end; if titan_os then return titan_os.exit(code == true and 0 or code == false and 1 or code) end; error('os.exit is unavailable outside an async Task on the browser target', 0) end"
#else
#define TITAN_LUA_BROWSER_PROFILE ""
#endif

/* Runtime helpers are linked into each Titan provider. A shared Lua DLL may
** export Lua internals, but does not own these helpers. Keep their existing
** ELF/Mach-O visibility and use ordinary extern declarations elsewhere. */
#if defined(__GNUC__) && ((__GNUC__*100 + __GNUC_MINOR__) >= 302) && \
    (defined(__ELF__) || defined(__MACH__))
#define TITAN_RUNTIME_FUNC __attribute__((visibility("internal"))) extern
#else
#define TITAN_RUNTIME_FUNC extern
#endif

/* Immutable native symbol capability; no Lua/Titan value belongs to it. */
typedef void *(*TitanModuleSymbols)(const char *symbol);
#define TITAN_MODULE_PRELOADS_KEY "Titan module preload providers"

/* The immutable resolver belongs to the image that created this module state.
** Every generated module's native payload starts with this exact header. */
typedef struct TitanModuleData {
  TitanModuleSymbols symbols;
} TitanModuleData;

/* These owning-state helpers reserve their temporary stack and preserve the
** entry top on success. They may allocate/raise. Names are length-aware so a
** native preload with an embedded zero byte never aliases another module.
** A NULL resolver publishes an ordinary native loader without a descriptor. */
TITAN_RUNTIME_FUNC TitanModuleSymbols titan_module_preload_symbols(lua_State *L,
    const char *name, size_t length, lua_CFunction loader);
TITAN_RUNTIME_FUNC void titan_module_preload(lua_State *L, const char *name,
    size_t length, lua_CFunction loader, TitanModuleSymbols symbols);
/* Append the Titan package searcher to this state's package.searchers once
** (a registry marker makes repeated calls from any image no-ops). Requires the
** package library; never computes a path or launches a process. Every
** Titan-owned state calls it after opening the Lua libraries. Implemented in
** titan_path.c; preserves the entry top. */
TITAN_RUNTIME_FUNC void titan_install_searcher(lua_State *L);
/* Share one refcounted libbacktrace snapshot holder across a Lua state and the
** independent states / worker threads it spawns via titan.lua. All helpers
** preserve the entry stack top; non-libbacktrace targets treat them as no-ops.
** titan_backtrace_snapshot_info is a diagnostic quiescent-state observer:
** generation and snapshot_id are read as independent atomic loads (not an
** atomic pair under concurrent invalidation), and snapshot_id is an opaque
** identity token valid only while the holder remains live. */
TITAN_RUNTIME_FUNC void *titan_backtrace_shared_handle(lua_State *L);
TITAN_RUNTIME_FUNC void titan_backtrace_inherit(lua_State *L, void *shared);
TITAN_RUNTIME_FUNC int titan_backtrace_snapshot_info(lua_State *L,
    lua_Integer *generation, lua_Integer *snapshot_id);
#if defined(TITAN_TARGET_BROWSER)
/* Replace io.tmpfile and os.tmpname, which the browser's stock Lua cannot
** provide, with versions that create files under /tmp. Every browser Lua
** state calls it after opening the Lua libraries; a missing io or os library
** is skipped. Implemented in titan.c; preserves the entry top. */
TITAN_RUNTIME_FUNC void titan_browser_install_tmp_io(lua_State *L);
#endif

/* Allocation-free monotonic clock in nanoseconds for titan.timer and
** titan.test. Returns -1 when the platform clock fails or exceeds
** lua_Integer range. */
TITAN_RUNTIME_FUNC lua_Integer titan_monotonic_ns(void);
TITAN_RUNTIME_FUNC lua_Integer titan_test_monotonic_ns(void);

/*
** Macro to convert between function pointers and object/void pointers.
** These casts are not portable ISO C, but the supported toolchains and
** POSIX dynamic-symbol contract provide them. (The '__extension__' in GNU
** compilers is only to avoid warnings.)
** Named titan_cast_func because Lua 5.5's llimits.h defines its own
** single-argument cast_func.
*/
#if defined(__GNUC__)
#define titan_cast_func(t, p) (__extension__(t)(p))
#else
#define titan_cast_func(t, p) ((t)(p))
#endif

/* Opaque ABI-owned brand stored as light userdata in every Titan function
** closure. It is compared only as raw pointer bits and must never be
** dereferenced. Together with the fixed upvalue slot/count, this
** astronomically unlikely sentinel distinguishes Titan closures without a
** Lua-registry lookup on generic calls. */
#define TITAN_BRAND ((void *)(uintptr_t)UINT64_C(0x649b61b49f68a8b2))

/* Implementation notes: doc/implementation/lua-interop-internals.md#discoverable-runtime-type-information */
#define TITAN_MT_TYPE ((void *)(uintptr_t)UINT64_C(0xD70BB58499779830))
#define TITAN_MT_STATICS ((void *)(uintptr_t)UINT64_C(0x83370ABAA56047AE))
#define TITAN_MT_MEMBERMAP ((void *)(uintptr_t)UINT64_C(0x310D781561E92F6D))
#define TITAN_MT_MOD ((void *)(uintptr_t)UINT64_C(0x54C6087BF019D23A))
#define TITAN_MT_PAYLOAD ((void *)(uintptr_t)UINT64_C(0xB7D24E619053AC8F))
#define TITAN_MT_PROJECT ((void *)(uintptr_t)UINT64_C(0x730AB98A6741201C))
#define TITAN_MT_CONSTRUCT ((void *)(uintptr_t)UINT64_C(0x730AB98A6741201D))
#define TITAN_MT_PUBLIC ((void *)(uintptr_t)UINT64_C(0x730AB98A6741201E))
/* Generated nominal codec bound by the declaring module (see transfer.h). */
#define TITAN_MT_CODEC ((void *)(uintptr_t)UINT64_C(0x730AB98A6741201F))

/*
** Titan types that have a metatable
*/
#define TITAN_ARRAY 1
#define TITAN_CONST_ARRAY 2
#define TITAN_RECORD 3
#define TITAN_UNION 4
#define TITAN_INTERFACE 5
#define TITAN_OWNED 6

#define TITAN_BACKTRACE_KEY "57d80578-2534-4856-ad3b-bde8cba4c445"
/* When set (boolean true) in the registry, errorhandler() KEEPS the existing
** TITAN_BACKTRACE_KEY slot instead of regenerating it, and clears the pin. A
** pending re-raise sets the pin so the original error's trace is preserved; a
** fresh error leaves it clear so it gets a freshly-captured trace. */
#define TITAN_TRACE_PINNED "5b3f0f7e-4b1a-4d2e-9a8c-2f6d4c1e7a90"
#define TITAN_MAIN_BOOTSTRAP_KEY "41c48a97-55a5-4514-a76f-79ab028ae6e0"
#define TITAN_MAIN_ARGC_KEY "fd9c8d85-f521-4052-92e6-8af5c349e5bb"
#define TITAN_MAIN_ARGV_KEY "fc1376f3-2cb7-48d4-969c-c02df930cf68"
#define TITAN_METATABLES_KEY "9db55616-03e8-4dec-8077-618025b1bb69"

#ifdef __GNUC__
#define TITAN_LIKELY(x) __builtin_expect((x), 1)
#define TITAN_UNLIKELY(x) __builtin_expect((x), 0)
#define TITAN_UNUSED __attribute__((unused))
#define TITAN_NOINLINE __attribute__((noinline))
#define TITAN_COLD __attribute__((cold))
#else
#define TITAN_LIKELY(x) (x)
#define TITAN_UNLIKELY(x) (x)
#define TITAN_UNUSED
#define TITAN_NOINLINE
#define TITAN_COLD
#endif

int errorhandler(lua_State *L);

/* True while a __gc finalizer runs (ordinary collection or lua_close), and
** inside the browser wrapper-release entry. Both bracket the call with
** GCSTPGC; the release body cannot reach coroutine or async operations. */
/* Implementation notes: doc/implementation/coroutines.md#finalizer-context */
static inline int titan_in_finalizer(lua_State *L) {
  return (G(L)->gcstp & GCSTPGC) != 0;
}

/* True while lua_close runs: luaC_freeallobjects sets GCSTPCLS before calling
** the pending finalizers. Lua ignores new finalizer registrations from then on,
** and no async Runtime loop runs again. */
/* Implementation notes: doc/implementation/libuv-runtime.md#lua-state-close-of-an-unretired-runtime */
static inline int titan_state_closing(lua_State *L) {
  return (G(L)->gcstp & GCSTPCLS) != 0;
}

/* Windows starts every new thread, libuv pool threads included, with x87
** precision control at 53 bits; the MinGW CRT sets the main thread to 64.
** Standard-library worker entries call this before each work item, so long
** double keeps the main thread's precision. Other targets need nothing. */
/* Implementation notes: doc/implementation/libuv-runtime.md#worker-floating-point-state */
#if defined(_WIN32)
#include <float.h>
static inline void titan_worker_fp_reset(void) { _fpreset(); }
#else
static inline void titan_worker_fp_reset(void) {}
#endif

/* Continue an abandoned-coroutine unwind from the current frame: jump to the
** next finally boundary or coroutine floor on L's error-recovery chain,
** closing exhausted Lua coroutines on the way. Never returns. */
TITAN_RUNTIME_FUNC TITAN_COLD l_noret titan_unwind(lua_State *L);

struct mco_coro;
typedef void (*titan_coroutine_entry)(lua_State *, Udata *, CClosure *,
                                      Udata *);
/* Run a coroutine entry above an unwind floor on its thread T, passing it the
** owner record. An unwind that reaches the floor closes T's remaining Lua
** frames and finishes the coroutine with an unwind transfer; a real error that
** escapes the entry is delivered to the resumer as an error transfer, and
** stays on T's stack as its root. */
TITAN_RUNTIME_FUNC void titan_coroutine_enter(lua_State *T, Udata *module,
    Udata *owner, struct mco_coro *co, titan_coroutine_entry entry);

static inline TValue lua_totvalue(lua_State *L, int idx) {
  if (TITAN_UNLIKELY(idx > 0)) {
    return *s2v(L->ci->func.p + idx);
  }
  if (TITAN_LIKELY(idx > LUA_REGISTRYINDEX)) {
    return *s2v(L->top.p + idx);
  }
  if (TITAN_LIKELY(idx < LUA_REGISTRYINDEX)) {
    return clCvalue(s2v(L->ci->func.p))->upvalue[LUA_REGISTRYINDEX - idx - 1];
  }
  return G(L)->l_registry;
}

static inline void lua_pushtvalue(lua_State *L, TValue value) {
  setobj2s(L, L->top.p, &value);
  L->top.p++;
}

/* Lightuserdata preserves address bits and exposes no pointed-to storage. */
static inline void lua_pushconstlightuserdata(lua_State *L, const void *value) {
  lua_pushlightuserdata(L, (void *)value);
}

static inline void *lua_togco(lua_State *L, int idx) {
  TValue value = lua_totvalue(L, idx);
  return gcvalue(&value);
}

static inline lua_State *titan_newthread(lua_State *L) {
  lua_State *thread = lua_newthread(L);
  /* Native coroutine entry bypasses a Lua entry wrapper. Reserve enough
   * stack while the parent call still owns the ordinary protected boundary,
   * so the generated function-scope catch can install its jump target before
   * its first potentially allocating GC check. */
  if (TITAN_UNLIKELY(!lua_checkstack(thread, LUA_MINSTACK)))
    luaL_error(L, "cannot reserve stack for Titan coroutine entry");
  lua_pushcfunction(thread, errorhandler);
  thread->errfunc = savestack(thread, thread->top.p - 1);
  return thread;
}

/* Implementation notes: doc/implementation/ffi-internals.md#header-support-files */
static inline lua_State *lmacro_thvalue(const TValue *o) { return thvalue(o); }

static inline Udata *lmacro_uvalue(const TValue *o) { return uvalue(o); }

static inline CClosure *lmacro_clCvalue(const TValue *o) { return clCvalue(o); }

static inline void *lmacro_pvalue(const TValue *o) { return pvalue(o); }

static inline int lmacro_ttype(const TValue *o) { return ttype(o); }

static inline int lmacro_ttypetag(const TValue *o) { return ttypetag(o); }

static inline int lmacro_ttisLclosure(const TValue *o) {
  return ttisLclosure(o);
}

static inline int lmacro_ttisCclosure(const TValue *o) {
  return ttisCclosure(o);
}

static inline int lmacro_ttisfulluserdata(const TValue *o) {
  return ttisfulluserdata(o);
}

static inline int lmacro_ttislcf(const TValue *o) { return ttislcf(o); }

static inline int lmacro_ttislightuserdata(const TValue *o) {
  return ttislightuserdata(o);
}

static inline lua_CFunction lmacro_fvalue(const TValue *o) { return fvalue(o); }

static inline void *lmacro_getudatamem(Udata *u) { return getudatamem(u); }

static inline void lmacro_sethvalue(lua_State *L, TValue *o, Table *t) {
  sethvalue(L, o, t);
}

TITAN_RUNTIME_FUNC void titan_unwind_clear_trace(lua_State *L);

static inline lua_State *lmacro_mainthread(lua_State *L) { return mainthread(G(L)); }
static inline ptrdiff_t lmacro_get_errfunc(lua_State *L) { return L->errfunc; }
static inline void lmacro_set_errfunc(lua_State *L, ptrdiff_t old) { L->errfunc = old; }

/* An entry that must not collect saves these bits, adds GCSTPGC as GCTM
** does around a finalizer, and restores them. The debt is untouched. */
static inline int lmacro_get_gcstp(lua_State *L) { return G(L)->gcstp; }
static inline void lmacro_set_gcstp(lua_State *L, int stop) { G(L)->gcstp = cast_byte(stop); }
static inline ptrdiff_t lmacro_savestack_top(lua_State *L) { return savestack(L, L->top.p - 1); }
static inline void *lmacro_unconst(const void *p) { return (void *)p; }

/* A browser image imports host functions from the Wasm module "env" and
** exports entry points by name; wasm-ld refuses any other undefined
** function. */
#if defined(__wasm__)
#define TITAN_WASM_IMPORT(name) __attribute__((import_module("env"), import_name(name)))
#define TITAN_WASM_EXPORT(name) __attribute__((export_name(name)))
#else
#define TITAN_WASM_IMPORT(name)
#define TITAN_WASM_EXPORT(name)
#endif

/* State scopes. A publishing `in s do ... end` statement links one
** publication of its Lua state; an adopting `in token do ... catch ... end`
** statement of a foreign function runs its block on a pooled callback thread
** of that state, or refuses. Implementation notes:
** doc/implementation/foreign-functions.md#state-scopes */
#define TITAN_SWITCH_CAP_NO_YIELD_V1 0x1u
#define TITAN_ADOPT_DONE 0
#define TITAN_ADOPT_RETURN 1
#define TITAN_ADOPT_REFUSED 2
#define TITAN_ADOPT_FAULT 3

/* Publish `place` for the statement whose frame owns the two stack slots at
** byte offset `slot` (savestack) and above. May allocate and raise; nothing is
** published unless it returns. */
TITAN_RUNTIME_FUNC void titan_scope_publish(lua_State *L, Udata *mod,
    titan_scope *place, const void *owner, ptrdiff_t slot);
/* Retract the publication named by `token`, which the publishing statement
** read right after publishing, and clear `place->token` when `place` still
** names that publication. Idempotent; never raises. */
TITAN_RUNTIME_FUNC void titan_scope_retract(lua_State *L, titan_scope *place,
    titan_scope_token token);
/* Called once per Lua state by its stack switcher (titan.coroutine 0.6.5 and
** newer) with its `struct mco_runtime`: opens the state's scope domain,
** records where the running coroutine is found, and declares the switcher's
** capabilities (TITAN_SWITCH_CAP_NO_YIELD_V1: it never suspends a stack that
** holds a live publication or an active adoption). May allocate and raise. */
TITAN_RUNTIME_FUNC void titan_scope_enable_switch(lua_State *L,
    struct mco_runtime *runtime);
/* True iff a tagged yield with `tag` (a `const TValue *`) from the running
** coroutine would suspend a stack that holds a live publication or an active
** adoption: the running coroutine or any resumer up to the tag's handler.
** Never raises. */
TITAN_RUNTIME_FUNC int titan_scope_yield_pinned(lua_State *L, const void *tag);
/* The thread whose publication L runs under: L itself unless L is the
** callback thread of an active adoption, then (transitively) the publishing
** thread. Never raises. */
TITAN_RUNTIME_FUNC lua_State *titan_adopt_root(lua_State *L);
/* Fault injection for validation builds: production builds (-O3 / __OPTIMIZE__)
** fold the hot-path check to 0 and do not ship test fault injection. */
#if !defined(__OPTIMIZE__)
TITAN_RUNTIME_FUNC void titan_scope_test_refuse(lua_State *L, int count);
TITAN_RUNTIME_FUNC void titan_scope_test_fault(lua_State *L, int count);
TITAN_RUNTIME_FUNC int titan_scope_test_take_fault(lua_State *L);
#else
static inline void titan_scope_test_refuse(lua_State *L, int count) {
  (void)L; (void)count;
}
static inline void titan_scope_test_fault(lua_State *L, int count) {
  (void)L; (void)count;
}
static inline int titan_scope_test_take_fault(lua_State *L) {
  (void)L;
  return 0;
}
#endif

/* A synchronous C callback on the browser target runs below a JavaScript frame
** that cannot suspend, so coroutine and async code must not switch stacks
** there. The browser bridge library's import reports whether any callback of
** the instance is running; native builds fold the check to 0. */
#if defined(__wasm__)
TITAN_WASM_IMPORT("titan_browser_in_callback") int titan_browser_in_callback(void);
static inline int titan_no_switch(lua_State *L) {
  (void)L;
  return titan_browser_in_callback() != 0;
}
#else
static inline int titan_no_switch(lua_State *L) { (void)L; return 0; }
#endif

#endif
