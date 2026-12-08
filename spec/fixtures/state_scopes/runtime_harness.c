/* State scope runtime fixtures that need allocator, hook, or thread control.
** Built against the installed SDK (titan.h, Lua internal headers, libtitan.a)
** by spec/coder/foreign_scope_callback_spec.lua; prints one "ok <name>" line
** per passing case and exits nonzero on the first failure. */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "titan.h"
#include "lauxlib.h"
#include "lualib.h"

#define CHECK(cond, what)                                                   \
  do {                                                                      \
    if (!(cond)) {                                                          \
      fprintf(stderr, "FAIL %s: %s (line %d)\n", current_case, what,        \
              __LINE__);                                                    \
      exit(1);                                                              \
    }                                                                       \
  } while (0)

static const char *current_case = "";
static char anchor;           /* this "module image" on the main OS thread */
static titan_scope scope;     /* storage the fixtures publish */
static titan_scope_token saved;

/* ---- allocator with injectable failures / GC-free adoption guard -------- */

static int fail_callinfo;     /* fail CallInfo-sized allocations */
static int failed_callinfo;   /* how many were refused */
static int forbid_thread_alloc; /* fail if a blocked-publisher adoption allocates a thread */

static void *test_alloc(void *ud, void *ptr, size_t osize, size_t nsize) {
  (void)ud;
  if (nsize == 0) {
    free(ptr);
    return NULL;
  }
  if (forbid_thread_alloc && ptr == NULL && nsize >= sizeof(lua_State)) {
    fprintf(stderr, "FAIL %s: unexpected thread allocation during adopt\n",
            current_case);
    exit(1);
  }
  /* Lua retries a failed allocation after an emergency collection, so the
  ** failure stays on until the fixture turns it off. */
  if (fail_callinfo && nsize == sizeof(CallInfo) && ptr == NULL) {
    failed_callinfo++;
    return NULL;
  }
  (void)osize;
  return realloc(ptr, nsize);
}

static lua_State *new_state(void) {
  lua_State *L = lua_newstate(test_alloc, NULL, 0);
  CHECK(L != NULL, "lua_newstate");
  luaL_openlibs(L);
  return L;
}

/* Reserve the statement's two slots g, g+1 at the top of the running C
** function, like a generated frame, and return g's byte offset. */
static ptrdiff_t reserve_slots(lua_State *L) {
  lua_pushnil(L);
  lua_pushnil(L);
  return savestack(L, L->top.p - 2);
}

static Udata *module_instance(lua_State *L) {
  lua_newuserdatauv(L, 1, 0);
  lua_setfield(L, LUA_REGISTRYINDEX, "state scope harness module");
  lua_getfield(L, LUA_REGISTRYINDEX, "state scope harness module");
  Udata *u = uvalue(s2v(L->top.p - 1));
  lua_pop(L, 1);
  return u;
}

/* The adoption a generated invoker performs, with a Lua body run on the
** callback thread: returns the disposition. */
static int body_calls;

static int body(lua_State *cb) {
  body_calls++;
  luaL_checkstack(cb, 64, "body");
  for (int i = 0; i < 64; i++) lua_pushinteger(cb, i);
  lua_gc(cb, LUA_GCCOLLECT);
  lua_settop(cb, 0);
  return 0;
}

static int adopt(titan_scope_token token, const void *owner, int raise) {
  titan_adopt_frame frame;
  lua_State *cb = titan_adopt_enter(token, owner, 8, &frame);
  if (cb == NULL) return TITAN_ADOPT_REFUSED;
  if (TITAN_SETJMP(frame.lj.b) == 0) {
    lua_pushcfunction(cb, body);
    lua_call(cb, 0, 0);
    if (raise) luaL_error(cb, "raised past the catch");
    titan_adopt_leave(&frame);
    return TITAN_ADOPT_DONE;
  }
  titan_adopt_abort(&frame);
  return TITAN_ADOPT_FAULT;
}

/* ---- fixture 2: first callback on a fresh thread; extendCI refusal ------ */

static int publish_adopt_retract(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_DONE,
        "the first adoption on a fresh callback thread is admitted");
  CHECK(adopt(saved, &anchor, 1) == TITAN_ADOPT_FAULT,
        "a fault past the catch lands on the adoption boundary");
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_DONE,
        "the callback thread is idle again after a fault");
  titan_scope_retract(L, &scope, saved);
  CHECK(scope.token.scope == 0 && scope.token.publication_id == 0,
        "ordinary retract clears the live place's token");
  titan_scope_retract(L, &scope, saved); /* idempotent */
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_REFUSED,
        "a copied retracted token is refused");
  CHECK(adopt(scope.token, &anchor, 0) == TITAN_ADOPT_REFUSED,
        "a cleared place's token is refused");
  return 0;
}

static int publish_only(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  fail_callinfo = 1;
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  titan_scope_retract(L, &scope, saved);
  return 0;
}

static void case_first_callback_and_extendci(void) {
  current_case = "first-callback";
  lua_State *L = new_state();
  lua_pushcfunction(L, publish_adopt_retract);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  CHECK(body_calls == 3, "every admitted body ran");
  lua_close(L);
  printf("ok first-callback\n");

  current_case = "extendci-refusal";
  L = new_state();
  StkId tbc_before = L->tbclist.p;
  memset(&scope, 0, sizeof(scope));
  lua_pushcfunction(L, publish_only);
  int status = lua_pcall(L, 0, 0, 0);
  fail_callinfo = 0;
  CHECK(status == LUA_ERRMEM,
        "a failed callback CallInfo raises LUA_ERRMEM on the publisher");
  CHECK(failed_callinfo > 0, "the CallInfo allocation was attempted");
  CHECK(L->tbclist.p == tbc_before, "nothing was linked");
  CHECK(scope.token.publication_id == 0, "the scope was not published");
  lua_settop(L, 0);
  lua_pushcfunction(L, publish_adopt_retract);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  lua_close(L);
  printf("ok extendci-refusal\n");
}

/* ---- fixture 3: pre-dispatch close failure; foreign thread -------------- */

static int hook_armed;

static void failing_call_hook(lua_State *L, lua_Debug *ar) {
  (void)ar;
  if (hook_armed) {
    hook_armed = 0;
    luaL_error(L, "call hook refuses the close method");
  }
}

static int publish_then_raise(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  hook_armed = 1;
  lua_sethook(L, failing_call_hook, LUA_MASKCALL, 0);
  return luaL_error(L, "the publishing frame dies without retracting");
}

static int publish_then_pop(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  /* What Lua's close does before a C-call-limit failure in its dispatch:
  ** pop the entry (lfunc.c poptbclist). */
  StkId tbc = L->tbclist.p;
  tbc -= tbc->tbclist.delta;
  L->tbclist.p = tbc;
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_REFUSED,
        "a popped guard entry is a dead publication");
  return 0;
}

static titan_scope_token foreign_token;
static int foreign_result;

static void *foreign_thread(void *arg) {
  static __thread char foreign_anchor;
  titan_adopt_frame frame;
  (void)arg;
  foreign_result =
      titan_adopt_enter(foreign_token, &foreign_anchor, 8, &frame) == NULL;
  /* A token whose scope field is not a record at all: the owner check
  ** refuses it before any read. */
  titan_scope_token bogus = foreign_token;
  bogus.scope = (uintptr_t)16;
  foreign_result &= titan_adopt_enter(bogus, &foreign_anchor, 8, &frame) == NULL;
  return NULL;
}

static int publish_for_foreign_thread(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  pthread_t thread;
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  foreign_token = scope.token;
  CHECK(pthread_create(&thread, NULL, foreign_thread, NULL) == 0, "thread");
  CHECK(pthread_join(thread, NULL) == 0, "join");
  CHECK(foreign_result, "another OS thread's adoption is refused by value");
  CHECK(adopt(foreign_token, &anchor, 0) == TITAN_ADOPT_DONE,
        "the publishing thread still adopts its live token");
  titan_scope_retract(L, &scope, foreign_token);
  return 0;
}

static void case_dead_records(void) {
  current_case = "close-hook";
  lua_State *L = new_state();
  /* More iterations than the record pool holds: each dead record must be
  ** reaped for the next publish to find a free one. */
  for (int i = 0; i < 100; i++) {
    lua_pushcfunction(L, publish_then_raise);
    CHECK(lua_pcall(L, 0, 0, 0) != LUA_OK, "the publishing frame raised");
    lua_sethook(L, NULL, 0, 0);
    CHECK(hook_armed == 0, "the close dispatch hit the failing hook");
    lua_settop(L, 0);
    CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_REFUSED,
          "a publication whose guard never ran is refused");
  }
  lua_pushcfunction(L, publish_adopt_retract);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  printf("ok close-hook\n");

  current_case = "popped-entry";
  for (int i = 0; i < 100; i++) {
    lua_pushcfunction(L, publish_then_pop);
    CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  }
  printf("ok popped-entry\n");

  current_case = "foreign-thread";
  lua_pushcfunction(L, publish_for_foreign_thread);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  lua_close(L);
  printf("ok foreign-thread\n");
}
/* ---- P0B-C1: reentrant domain open under GC finalizer ------------------- */

static titan_scope reentrant_inner_scope;
static titan_scope_token reentrant_inner_token;
static int reentrant_finalizer_ran;

static int reentrant_gc(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  reentrant_finalizer_ran++;
  titan_scope_publish(L, mod, &reentrant_inner_scope, &anchor, slot);
  reentrant_inner_token = reentrant_inner_scope.token;
  CHECK(adopt(reentrant_inner_token, &anchor, 0) == TITAN_ADOPT_DONE,
        "reentrant finalizer publication adopts cleanly");
  titan_scope_retract(L, &reentrant_inner_scope, reentrant_inner_token);
  return 0;
}

static int trigger_reentrant_open(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  /* Create garbage with __gc so lua_newuserdatauv during first domain open
  ** triggers a finalizer that opens the canonical domain first. */
  lua_createtable(L, 0, 1);
  lua_pushcfunction(L, reentrant_gc);
  lua_setfield(L, -2, "__gc");
  for (int i = 0; i < 16; i++) {
    lua_newuserdatauv(L, 128, 0);
    lua_pushvalue(L, -2);
    lua_setmetatable(L, -2);
    lua_pop(L, 1);
  }
  lua_pop(L, 1);
  lua_gc(L, LUA_GCINC);
  lua_gc(L, LUA_GCPARAM, LUA_GCPPAUSE, 1);
  lua_gc(L, LUA_GCPARAM, LUA_GCPSTEPMUL, 10000);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  CHECK(reentrant_finalizer_ran > 0, "finalizer ran during domain open");
  CHECK(saved.domain_id == reentrant_inner_token.domain_id,
        "outer publish joined the canonical domain opened by the finalizer");
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_DONE,
        "outer token adopts cleanly on the canonical domain");
  titan_scope_retract(L, &scope, saved);
  return 0;
}

/* ---- P0B-C2: nested adoption of the SAME outer token (zero alloc on L) -- */

static titan_scope_token same_outer_token;
static int nested_same_depth;
static int nested_same_reached;

static int nested_same_body(lua_State *cb) {
  nested_same_reached++;
  if (nested_same_depth < 4) {
    titan_adopt_frame frame;
    nested_same_depth++;
    lua_State *inner_cb = titan_adopt_enter(same_outer_token, &anchor, 8, &frame);
    CHECK(inner_cb != NULL, "same outer token re-adopts without allocating on L");
    if (TITAN_SETJMP(frame.lj.b) == 0) {
      lua_pushcfunction(inner_cb, nested_same_body);
      lua_call(inner_cb, 0, 0);
      titan_adopt_leave(&frame);
    } else {
      titan_adopt_abort(&frame);
      CHECK(0, "nested same-token body faulted");
    }
    nested_same_depth--;
  }
  (void)cb;
  return 0;
}

static int run_nested_same_token(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  same_outer_token = scope.token;
  nested_same_depth = 0;
  nested_same_reached = 0;
  forbid_thread_alloc = 1;
  titan_adopt_frame frame;
  lua_State *cb = titan_adopt_enter(same_outer_token, &anchor, 8, &frame);
  CHECK(cb != NULL, "initial adoption succeeded");
  if (TITAN_SETJMP(frame.lj.b) == 0) {
    lua_pushcfunction(cb, nested_same_body);
    lua_call(cb, 0, 0);
    titan_adopt_leave(&frame);
  } else {
    titan_adopt_abort(&frame);
    CHECK(0, "outer same-token body faulted");
  }
  forbid_thread_alloc = 0;
  CHECK(nested_same_reached == 5, "all 5 nested levels of the same token ran");
  titan_scope_retract(L, &scope, same_outer_token);
  return 0;
}

/* ---- P0B-C3: null scope place refusal ----------------------------------- */

static int publish_null_scope(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_scope_publish(L, mod, NULL, &anchor, slot);
  return 0;
}

/* ---- P0B-C13: stock coroutine.close(coroutine.running()) in body & catch - */

static int self_close_chunk(lua_State *cb) {
  CHECK(luaL_dostring(cb, "coroutine.close(coroutine.running())") == LUA_OK,
        "unreachable after self-close");
  return 0;
}

static int self_close_in_catch_chunk(lua_State *cb) {
  CHECK(luaL_dostring(cb,
      "local ok = pcall(function() error('trigger-catch') end)\n"
      "assert(not ok)\n"
      "coroutine.close(coroutine.running())") == LUA_OK,
        "unreachable after catch self-close");
  return 0;
}

static int adopt_self_close(titan_scope_token token, lua_CFunction fn) {
  titan_adopt_frame frame;
  lua_State *cb = titan_adopt_enter(token, &anchor, 8, &frame);
  if (cb == NULL) return TITAN_ADOPT_REFUSED;
  if (TITAN_SETJMP(frame.lj.b) == 0) {
    lua_pushcfunction(cb, fn);
    lua_call(cb, 0, 0);
    titan_adopt_leave(&frame);
    return TITAN_ADOPT_DONE;
  }
  titan_adopt_abort(&frame);
  return TITAN_ADOPT_FAULT;
}

static int run_self_close_cases(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  CHECK(adopt_self_close(saved, self_close_chunk) == TITAN_ADOPT_FAULT,
        "stock coroutine.close(running) in body lands on adopt fault boundary");
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_DONE,
        "callback thread recovers cleanly after body self-close");
  CHECK(adopt_self_close(saved, self_close_in_catch_chunk) == TITAN_ADOPT_FAULT,
        "stock coroutine.close(running) in catch lands on adopt fault boundary");
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_DONE,
        "callback thread recovers cleanly after catch self-close");
  titan_scope_retract(L, &scope, saved);
  return 0;
}

/* ---- P0B-C13: C hook inheritance vs Lua debug.sethook isolation --------- */

static int c_hook_hits;
static void count_c_hook(lua_State *L, lua_Debug *ar) {
  (void)L; (void)ar;
  c_hook_hits++;
}

static int install_lua_hook_inside_cb(lua_State *cb) {
  CHECK(luaL_dostring(cb,
      "debug.sethook(function() _G.__leaked_lua_hook = (_G.__leaked_lua_hook or 0) + 1 end, 'c')")
      == LUA_OK, lua_tostring(cb, -1));
  return 0;
}

static int call_lua_noop(lua_State *cb) {
  CHECK(luaL_dostring(cb, "local function f() return 1 end; f()") == LUA_OK,
        lua_tostring(cb, -1));
  return 0;
}

static int run_hook_isolation(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  titan_adopt_frame frame;
  lua_State *cb;
  /* Publisher A installs a native C hook: adopted body inherits it. */
  c_hook_hits = 0;
  lua_sethook(L, count_c_hook, LUA_MASKCALL, 0);
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_DONE, "C-hook adopt");
  CHECK(c_hook_hits > 0, "native C hook ran inside adopted callback");
  titan_scope_retract(L, &scope, saved);
  lua_sethook(L, NULL, 0, 0);

  /* Adopted body sets a Lua debug.sethook on cb; finish must clear _HOOKKEY[cb]. */
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  cb = titan_adopt_enter(saved, &anchor, 8, &frame);
  CHECK(cb != NULL, "lua-hook install enter");
  if (TITAN_SETJMP(frame.lj.b) == 0) {
    lua_pushcfunction(cb, install_lua_hook_inside_cb);
    lua_call(cb, 0, 0);
    titan_adopt_leave(&frame);
  } else {
    titan_adopt_abort(&frame);
    CHECK(0, "lua-hook install faulted");
  }
  titan_scope_retract(L, &scope, saved);

  /* Publisher B installs its own Lua debug.sethook and publishes: cb must NOT
  ** inherit stale _HOOKKEY[cb] from the prior adopted body. */
  CHECK(luaL_dostring(L,
      "_G.__leaked_lua_hook = 0; debug.sethook(function() end, 'c')") == LUA_OK,
      lua_tostring(L, -1));
  c_hook_hits = 0;
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  cb = titan_adopt_enter(saved, &anchor, 8, &frame);
  CHECK(cb != NULL, "publisher B enter");
  if (TITAN_SETJMP(frame.lj.b) == 0) {
    lua_pushcfunction(cb, call_lua_noop);
    lua_call(cb, 0, 0);
    titan_adopt_leave(&frame);
  } else {
    titan_adopt_abort(&frame);
    CHECK(0, "publisher B faulted");
  }
  titan_scope_retract(L, &scope, saved);
  CHECK(luaL_dostring(L, "debug.sethook()") == LUA_OK, lua_tostring(L, -1));
  lua_getglobal(L, "__leaked_lua_hook");
  CHECK(lua_tointeger(L, -1) == 0, "stale Lua debug.sethook leaked across cb reuse");
  lua_pop(L, 1);
  CHECK(c_hook_hits == 0, "stale C hook leaked to Publisher B");
  return 0;
}

static void case_r1_closures(void) {
  lua_State *L;
  current_case = "reentrant-domain-open";
  L = new_state();
  lua_pushcfunction(L, trigger_reentrant_open);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  lua_close(L);
  printf("ok reentrant-domain-open\n");

  current_case = "nested-same-token";
  L = new_state();
  lua_pushcfunction(L, run_nested_same_token);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  lua_close(L);
  printf("ok nested-same-token\n");

  current_case = "null-scope";
  L = new_state();
  lua_pushcfunction(L, publish_null_scope);
  CHECK(lua_pcall(L, 0, 0, 0) != LUA_OK, "null scope place must raise");
  lua_close(L);
  printf("ok null-scope\n");

  current_case = "self-close";
  L = new_state();
  lua_pushcfunction(L, run_self_close_cases);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  lua_close(L);
  printf("ok self-close\n");

  current_case = "hook-isolation";
  L = new_state();
  lua_pushcfunction(L, run_hook_isolation);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK, lua_tostring(L, -1));
  lua_close(L);
  printf("ok hook-isolation\n");
}

int main(void) {
  case_first_callback_and_extendci();
  case_dead_records();
  case_r1_closures();
  return 0;
}
