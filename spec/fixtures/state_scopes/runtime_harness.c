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

/* ---- allocator with one injectable failure ------------------------------ */

static int fail_callinfo;     /* fail CallInfo-sized allocations */
static int failed_callinfo;   /* how many were refused */

static void *test_alloc(void *ud, void *ptr, size_t osize, size_t nsize) {
  (void)ud;
  if (nsize == 0) {
    free(ptr);
    return NULL;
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
  titan_scope_retract(L, saved);
  titan_scope_retract(L, saved); /* idempotent */
  CHECK(adopt(saved, &anchor, 0) == TITAN_ADOPT_REFUSED,
        "a retracted token is refused");
  return 0;
}

static int publish_only(lua_State *L) {
  Udata *mod = module_instance(L);
  ptrdiff_t slot = reserve_slots(L);
  fail_callinfo = 1;
  titan_scope_publish(L, mod, &scope, &anchor, slot);
  saved = scope.token;
  titan_scope_retract(L, saved);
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
  titan_scope_retract(L, foreign_token);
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

int main(void) {
  case_first_callback_and_extendci();
  case_dead_records();
  return 0;
}
