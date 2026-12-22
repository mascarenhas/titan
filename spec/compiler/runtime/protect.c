/* Real Lua/LLVM boundary, with the same nested close and coroutine floor as
** generated code. This runs unchanged on a native stack and JSPI stacks. */
#include "lua.h"
#include "ldo.h"
#include "titan.h"
#include "minicoro.h"

#define check(c) do { if (!(c)) { \
  fprintf(stderr, "protect:%d: %s\n", __LINE__, #c); abort(); \
} } while (0)

typedef enum { NORMAL, RAISE, REPLACE, FAIL_ALLOC, FAIL_RECOVERY, ABANDON } Mode;

typedef struct {
  Mode mode;
  int failing, denied, events, finalizing;
  ptrdiff_t home;
  mco_coro *co;
  lua_State *thread;
  TValue tag;
} Probe;

extern int protected_call(lua_State *L, int cleanup, int *observed);

/* Force every successful growth to move; keep denying growth until the
** outer catch has saved both roots and finished checking them. */
static void *allocate(void *ud, void *old, size_t before, size_t size) {
  Probe *p = ud;
  if (!size) { free(old); return NULL; }
  if (p->failing) { ++p->denied; return NULL; }
  void *block = malloc(size);
  if (block && old) {
    memcpy(block, old, before < size ? before : size);
    free(old);
  }
  return block;
}

static Probe *probe(lua_State *L) {
  void *ud;
  lua_getallocf(L, &ud);
  return ud;
}

static void event(Probe *p, int digit) {
  p->events = p->events * 10 + digit;
}

static int capture(lua_State *L) {
  int result = errorhandler(L);
  /* Keep the captured trace pinned while landing, even on emergency GC. */
  lua_pushboolean(L, 1);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_TRACE_PINNED);
  if (probe(L)->mode == FAIL_RECOVERY) probe(L)->failing = 1;
  return result;
}

static int closer(lua_State *L) {
  Probe *p = probe(L);
  int id = *(int *)lua_touserdata(L, 1);
  event(p, id);
  if (p->finalizing) {
    check(id == 1 && lua_gettop(L) == 1);
    return 0;
  }
  check(lua_isstring(L, 2));
  if (p->failing) {
    check(!lua_checkstack(L, 100000));
  } else {
    lua_gc(L, LUA_GCCOLLECT);
    check(ttistable(s2v(restorestack(L, p->home))));
  }
  if (id == 2 && p->mode == REPLACE) {
    lua_pushliteral(L, "replacement");
    return lua_error(L);
  }
  if (id == 2 && p->mode == ABANDON) {
    check(mco_yield(p->co, &p->tag) == MCO_SUCCESS);
    check(p->finalizing && titan_in_finalizer(L));
    titan_unwind(L);
  }
  return 0;
}

static int raise_from_lua(lua_State *L) {
  Probe *p = probe(L);
  for (int i = 1; i <= 2; ++i) {
    *(int *)lua_newuserdatauv(L, sizeof(int), 0) = i;
    lua_newtable(L);
    lua_pushcfunction(L, closer);
    lua_setfield(L, -2, "__close");
    lua_setmetatable(L, -2);
    lua_toclose(L, -1);
  }
  /* Stack growth invalidates every borrowed StkId in the parent. */
  uintptr_t before = (uintptr_t)L->stack.p;
  check(lua_checkstack(L, 8192));
  check((uintptr_t)L->stack.p != before);
  if (p->mode == FAIL_ALLOC) {
    static const char bytes[1024] = {0};
    p->failing = 1;
    lua_pushlstring(L, bytes, sizeof(bytes));
    abort();
  }
  lua_pushliteral(L, "raised");
  return lua_error(L);
}

/* Called by the outlined LLVM body. */
void protected_action(lua_State *L) {
  if (probe(L)->mode == NORMAL) return;
  lua_pushcfunction(L, raise_from_lua);
  lua_call(L, 0, 0);
  abort();
}

static void cleanup(lua_State *L, void *env) {
  Probe *p = env;
  check(titan_in_finalizer(L));
  event(p, 3);
}

static void run_case(lua_State *L, void *env) {
  Probe *p = env;
  int top = lua_gettop(L);
  check(lua_checkstack(L, 16));
  ptrdiff_t saved = L->errfunc;
  lua_pushcfunction(L, capture);
  L->errfunc = savestack(L, L->top.p - 1);
  lua_pushliteral(L, TITAN_BACKTRACE_KEY);
  lua_pushliteral(L, TITAN_TRACE_PINNED);
  lua_pushliteral(L, "");
  TString *trace = tsvalue(s2v(L->top.p - 3));
  TString *pin = tsvalue(s2v(L->top.p - 2));
  TString *empty = tsvalue(s2v(L->top.p - 1));
  lua_newtable(L);
  p->home = savestack(L, L->top.p - 1);
  lua_pushnil(L);
  lua_pushnil(L);
  ptrdiff_t error_slot = savestack(L, L->top.p - 2);
  ptrdiff_t trace_slot = savestack(L, L->top.p - 1);
  ptrdiff_t level = savestack(L, L->top.p);
  ptrdiff_t handler = L->errfunc;
  lua_longjmp *outer = L->errorJmp;
  CallInfo *ci = L->ci;
  l_uint32 calls = L->nCcalls;
  lu_byte hooks = L->allowhook;
  int observed = 0;
  int marked = p->mode != REPLACE;
  int status = protected_call(L, marked, &observed);
  check(L->errorJmp == outer && L->ci == ci && L->allowhook == hooks);
  check(L->nCcalls == calls && L->errfunc == handler);
  if (p->mode == NORMAL) {
    check(status == LUA_OK && observed == 42);
  } else {
    check(observed == 41);
    check(status == (p->mode == FAIL_ALLOC ? LUA_ERRMEM : LUA_ERRRUN));
    status = titan_protect_close(L, level, status, marked);
    check(L->errorJmp == outer && L->ci == ci && L->allowhook == hooks);
    check(L->nCcalls == calls && L->errfunc == handler);
    int denied = p->denied;
    titan_protect_snapshot(L, level, status, error_slot, trace_slot, trace, pin, empty);
    check(p->denied == denied);
    TValue v;
    check(tagisempty(luaH_getstr(hvalue(&G(L)->l_registry), trace, &v)) || ttisnil(&v));
    check(tagisempty(luaH_getstr(hvalue(&G(L)->l_registry), pin, &v)) || ttisnil(&v));
    if (status == TITAN_STATUS_UNWIND) {
      check(p->mode == ABANDON && p->events == 2);
      titan_unwind_close(L, level);
      check(titan_protect(L, cleanup, p, 0) == LUA_OK);
      titan_unwind(L);
    }
    check(L->top.p == restorestack(L, level));
    check(status == (p->mode == FAIL_ALLOC ? LUA_ERRMEM : LUA_ERRRUN));
    event(p, 3);  /* deferred action */
    check(p->events == 213);
    const char *expected = p->mode == FAIL_ALLOC ? "not enough memory" :
                           p->mode == REPLACE ? "replacement" : "raised";
    check(lua_type(L, -2) == LUA_TSTRING && !strcmp(lua_tostring(L, -2), expected));
    check(lua_type(L, -1) == LUA_TSTRING);
    check((lua_rawlen(L, -1) == 0) == (p->mode == FAIL_ALLOC));
    if (p->mode == FAIL_ALLOC || p->mode == FAIL_RECOVERY) {
      check(p->failing && p->denied >= 2);
      p->failing = 0;
    }
    event(p, 4);  /* catch */
  }
  L->errfunc = saved;
  lua_settop(L, top);
}

static void coroutine_entry(lua_State *L, Udata *module, CClosure *closure, Udata *owner) {
  (void)module; (void)closure; (void)owner;
  /* The walker must skip this catch-only boundary and jump to the floor. */
  (void)titan_protect(L, run_case, probe(L), 0);
  abort();
}

static void coroutine_start(mco_coro *co) {
  Probe *p = mco_get_user_data(co);
  titan_coroutine_enter(p->thread, NULL, NULL, co, coroutine_entry);
}

static int abandon(lua_State *L) {
  Probe *p = probe(L);
  p->finalizing = 1;
  check(mco_resume(p->co, &p->tag) == MCO_SUCCESS);
  check(mco_status(p->co) == MCO_DEAD && p->thread->errorJmp == NULL);
  int flag;
  TValue payload;
  check(mco_pop(p->co, &flag, sizeof(flag)) == MCO_SUCCESS && flag == 2);
  check(mco_pop(p->co, &payload, sizeof(payload)) == MCO_SUCCESS && ttisnil(&payload));
  check(mco_destroy(p->co) == MCO_SUCCESS);
  p->co = NULL;
  return 0;
}

static void test_abandon(lua_State *L, Probe *p) {
  lua_newuserdatauv(L, 0, 1);
  p->thread = lua_newthread(L);
  check(lua_setiuservalue(L, -2, 1));
  lua_newtable(L);
  lua_pushcfunction(L, abandon);
  lua_setfield(L, -2, "__gc");
  lua_setmetatable(L, -2);
  mco_desc desc = mco_desc_init(coroutine_start, TITAN_COROUTINE_STACK_SIZE);
  desc.user_data = p;
  setnilvalue(&p->tag);
  check(mco_create(&p->co, &desc) == MCO_SUCCESS);
  check(mco_resume(p->co, &p->tag) == MCO_SUCCESS);
  check(mco_status(p->co) == MCO_SUSPENDED && p->events == 2);
  lua_pop(L, 1);
  lua_gc(L, LUA_GCCOLLECT);
  lua_gc(L, LUA_GCCOLLECT);
  check(p->co == NULL && p->events == 213);
}

enum { DEPTH = 128 };
typedef struct { int count; uintptr_t first, last; } Depth;

extern void nested(lua_State *L, void *env);

int observe_boundary(lua_State *L, void *env) {
  Depth *depth = env;
  uintptr_t address = (uintptr_t)L->errorJmp;
  if (!depth->count) depth->first = address;
  if (++depth->count < DEPTH) return 1;
  depth->last = address;
  return 0;
}

static int run(void) {
  Probe p = {0};
  lua_State *L = lua_newstate(allocate, &p, 42);
  check(L != NULL && LUA_VERSION_RELEASE_NUM == 50501);
  for (p.mode = NORMAL; p.mode < ABANDON; ++p.mode) {
    p.events = p.denied = 0;
    lua_gc(L, LUA_GCCOLLECT);
    run_case(L, &p);
    check(!p.failing && lua_gettop(L) == 0 && L->errorJmp == NULL);
    check(p.events == (p.mode == NORMAL ? 0 : 2134));
  }
  p.events = 0;
  test_abandon(L, &p);
  Depth depth = {0};
  check(titan_protect(L, nested, &depth, 1) == LUA_OK);
  check(depth.count == DEPTH && depth.first > depth.last && L->errorJmp == NULL);
  size_t stride = (depth.first - depth.last) / (DEPTH - 1);
#if !defined(__SANITIZE_ADDRESS__) && !(defined(__has_feature) && __has_feature(address_sanitizer))
  check(stride <= 2 * sizeof(lua_longjmp) + 128);
#endif
  lua_close(L);
  printf("%s: normal, growth, replacement, OOM, trace, abandonment; "
         "%d boundaries, %zu bytes/level (jump record %zu)\n",
         LUA_RELEASE, DEPTH, stride, sizeof(lua_longjmp));
  fflush(stdout);
  return 0;
}

#ifdef __wasm__
__attribute__((export_name("titan_browser_trace_identity")))
const char *identity(void) {
  return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
}
__attribute__((export_name("titan_browser_entry")))
int entry(uint64_t id) { check(id == 1); return run(); }
#else
int main(void) { return run(); }
#endif
