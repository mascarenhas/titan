/* A real, tagged, three-stack Lua/LLVM application. No C-stack root maps:
** the child, its Lua thread and pending packet use ordinary Lua owner edges. */
#include "titan.h"
#include "minicoro.h"
#include "lualib.h"
#ifndef TITAN_TARGET_BROWSER
#include <dlfcn.h>
#include <pthread.h>
#endif

#define CHECK(c) do { if (!(c)) { \
  fprintf(stderr, "coro:%d: %s\n", __LINE__, #c); fflush(stderr); abort(); \
} } while (0)
#define LAYERS 3
#define LEAF (LAYERS - 1)
#define CHECKED_RESERVE (LUA_MINSTACK + 8)

typedef struct Run Run;
typedef struct Layer {
  lua_State *thread;
  Udata *owner;
  mco_coro *co;
  TValue tag;
  int index;
} Layer;
struct Run {
  lua_State *L;
  Udata *module;
  mco_runtime runtime;
  Layer layers[LAYERS];
  titan_scope root_scope;
  int calls, returns, cleanups, events, abandon_case, callbacks;
  int abandoning, finalized, resumed;
};
static TITAN_THREAD_LOCAL char anchor;
static Run *current;
static lua_CFunction provider;
extern int exe_titanentry_lua(lua_State *);
extern int coro_raw(const titan_scope_token *, const void *, int, void *, int *, int *);
#ifdef TITAN_TARGET_BROWSER
extern int provider_titanentry_lua(lua_State *);
#endif

static const TitanTransferModule roster = {"coro", 0, NULL};
static const TitanRuntimeModule view = {.name = "coro", .transfer = &roster};
static void *symbols(const char *name) {
  return !strcmp(name, TITAN_TRANSFER_MANIFEST_SYMBOL) ? (void *)&roster : NULL;
}

static titan_scope_token publish(lua_State *L, titan_scope *place) {
  luaL_checkstack(L, 4, "publish slots");
  ptrdiff_t slots = savestack(L, L->top.p);
  lua_pushnil(L);
  lua_pushnil(L);
  titan_scope_publish(L, current->module, place, &anchor, slots);
  CHECK(place->token.scope && place->token.owner == &anchor && place->token.publication_id);
  return place->token;
}
static void retract(lua_State *L, titan_scope *place, const titan_scope_token *saved) {
  titan_scope_unpublish(L, place, saved);
  CHECK(ttisnil(s2v(L->top.p - 1)) && ttisnil(s2v(L->top.p - 2)));
  lua_pop(L, 2);
}

typedef enum { SIMPLE, GIVE_RESULT, NEST, CALLBACK_LIMIT, FAULT, PINNED, CLOSE_SELF } Action;
typedef struct Request {
  const titan_scope_token *token;
  Action mode;
  int depth;
  lua_State *origin;
} Request;
typedef struct Environment { Request *request; int *capture; int *result; } Environment;

static int invoke(Request *request, const void *owner, int reserve) {
  int capture = -1, result = -1;
  int outcome = coro_raw(request->token, owner, reserve, request, &capture, &result);
  CHECK(capture == (outcome == TITAN_ADOPT_REFUSED ? 10 : 11));
  CHECK(result == (outcome == TITAN_ADOPT_RETURN ? 42 : -1));
  return outcome;
}
static int adopt_nested(lua_State *cb) {
  Request *request = lua_touserdata(cb, 1);
  Request next = {request->token, NEST, request->depth + 1, request->origin};
  int outcome = invoke(&next, &anchor, CHECKED_RESERVE);
  CHECK(outcome == (next.depth == 16 ? TITAN_ADOPT_REFUSED : TITAN_ADOPT_DONE));
  return 0;
}
static int adopt_cleanup(lua_State *cb) {
  CHECK(!lua_isyieldable(cb));
  ++current->cleanups;
  return 0;
}
int adopt_action(lua_State *cb, Udata *mod, CClosure *fn, Environment *env) {
  Request *request = env->request;
  CHECK(current->module == mod && !fn && cb != request->origin && !lua_isyieldable(cb));
  CHECK(titan_adopt_root(cb) == request->origin && *env->capture == 11 && *env->result == -1);
  CHECK(lua_gettop(cb) == 0 && cb->errfunc && cb->errorJmp);
  ++current->callbacks;
  switch (request->mode) {
    case SIMPLE:
      luaL_checkstack(cb, 8192, "growing callback stack");
      lua_gc(cb, LUA_GCCOLLECT);
      break;
    case GIVE_RESULT: return TITAN_ADOPT_RETURN;
    case NEST:
      lua_pushcfunction(cb, adopt_nested);
      lua_pushlightuserdata(cb, request);
      lua_call(cb, 1, 0);
      break;
    case CALLBACK_LIMIT: {
      l_uint32 saved = cb->nCcalls;
      cb->nCcalls = LUAI_MAXCCALLS - 1;
      CHECK(invoke(request, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
      cb->nCcalls = saved;
      break;
    }
    case FAULT:
      lua_newuserdatauv(cb, 0, 0);
      lua_newtable(cb);
      lua_pushcfunction(cb, adopt_cleanup);
      lua_setfield(cb, -2, "__close");
      lua_setmetatable(cb, -2);
      lua_toclose(cb, -1);
      return luaL_error(cb, "past adopted catch");
    case CLOSE_SELF:
      CHECK(luaL_loadstring(cb, "coroutine.close(coroutine.running())") == LUA_OK);
      lua_call(cb, 0, 0);
      abort();
    case PINNED:
      CHECK(titan_scope_yield_pinned(cb, &current->layers[LEAF].tag));
      break;
  }
  return TITAN_ADOPT_DONE;
}
#ifndef TITAN_TARGET_BROWSER
static void *other_thread(void *opaque) {
  Request *request = opaque;
  CHECK(invoke(request, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  return NULL;
}
#endif
static int publish_and_raise(lua_State *L) {
  titan_scope *place = lua_touserdata(L, 1);
  publish(L, place);
  return luaL_error(L, "early exit");
}
static int scopes(lua_State *L) {
  int top = lua_gettop(L);
  titan_scope place = {0};
  titan_scope_token saved = publish(L, &place);
  Request req = {&saved, SIMPLE, 0, L};
  luaL_checkstack(L, 16384, "moving publication");
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_DONE);
  req.mode = GIVE_RESULT;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_RETURN);
  int prior = current->callbacks;
  req.mode = NEST;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_DONE);
  CHECK(current->callbacks == prior + 16);
  req.mode = CALLBACK_LIMIT;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_DONE);
  prior = current->callbacks;
  l_uint32 calls = L->nCcalls;
  L->nCcalls = LUAI_MAXCCALLS - 1;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  L->nCcalls = calls;
  CHECK(invoke(&req, &anchor, INT_MAX) == TITAN_ADOPT_REFUSED);
  CHECK(invoke(&req, &anchor, -1) == TITAN_ADOPT_REFUSED);
  CHECK(invoke(&req, &place, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  titan_scope_token wrong = saved;
  wrong.domain_id ^= 1;
  req.token = &wrong;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  req.token = &saved;
#ifndef TITAN_TARGET_BROWSER
  pthread_t thread;
  CHECK(pthread_create(&thread, NULL, other_thread, &req) == 0);
  CHECK(pthread_join(thread, NULL) == 0);
#endif
  CHECK(current->callbacks == prior);
  req.mode = FAULT;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_FAULT);
  CHECK(current->cleanups == 1 && L->nCcalls == calls);
  req.mode = CLOSE_SELF;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_FAULT);
  req.mode = SIMPLE;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_DONE);
  retract(L, &place, &saved);
  CHECK(!place.token.scope && invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  titan_scope_token fresh = publish(L, &place);
  CHECK(fresh.publication_id != saved.publication_id);
  titan_scope_unpublish(L, &place, &saved);
  CHECK(place.token.publication_id == fresh.publication_id);
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  req.token = &fresh;
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_DONE);
  retract(L, &place, &fresh);
  lua_pushcfunction(L, publish_and_raise);
  lua_pushlightuserdata(L, &place);
  CHECK(lua_pcall(L, 1, 0, 0) == LUA_ERRRUN && !strcmp(lua_tostring(L, -1), "early exit"));
  lua_pop(L, 1);
  req.token = &place.token;
  CHECK(place.token.scope && invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_REFUSED);
  CHECK(lua_gettop(L) == top);
  return 0;
}

/* PENDING is the only owner of a just-yielded table while its source is
** parked. The raw minicoro byte queue is not scanned by Lua. */
enum { THREAD, PENDING, CHILD, MODULE };
static void packet(lua_State *L, Layer *layer, const TValue *value, int flag) {
  CHECK(layer->co->bytes_stored == 0);
  setobj(L, &layer->owner->uv[PENDING].uv, value);
  luaC_barrierback(L, obj2gco(layer->owner), value);
  CHECK(mco_push(layer->co, value, sizeof(*value)) == MCO_SUCCESS);
  CHECK(mco_push(layer->co, &flag, sizeof(flag)) == MCO_SUCCESS);
}
static int receive(lua_State *L, Layer *layer) {
  TValue value;
  int flag;
  CHECK(mco_pop(layer->co, &flag, sizeof(flag)) == MCO_SUCCESS);
  CHECK(mco_pop(layer->co, &value, sizeof(value)) == MCO_SUCCESS);
  CHECK(!layer->co->bytes_stored);
  lua_pushtvalue(L, value);
  setnilvalue(&layer->owner->uv[PENDING].uv);
  return flag;
}
static void send_table(lua_State *L, Layer *layer, int result) {
  lua_createtable(L, 1, 0);
  lua_pushinteger(L, result);
  lua_rawseti(L, -2, 1);
  TValue value = lua_totvalue(L, -1);
  packet(L, layer, &value, 1);
  lua_pop(L, 1);
}
static void expect_table(lua_State *L, Layer *layer, int expected) {
  CHECK(receive(L, layer) == 1 && lua_istable(L, -1));
  CHECK(lua_rawgeti(L, -1, 1) == LUA_TNUMBER && lua_tointeger(L, -1) == expected);
  lua_pop(L, 2);
}

/* Actual callback from the innermost interpreted Lua activation. */
static int park(lua_State *L) {
  Layer *leaf = &current->layers[LEAF];
  CHECK(current->runtime.current_co == leaf->co);
  CHECK(mco_is_yieldable(leaf->co, &current->layers[0].tag));
  CHECK(titan_scope_yield_pinned(L, &current->layers[0].tag));
  CHECK(!titan_scope_yield_pinned(L, &leaf->tag));
  Request req = {&current->root_scope.token, PINNED, 0, current->L};
  CHECK(invoke(&req, &anchor, CHECKED_RESERVE) == TITAN_ADOPT_DONE);
  CHECK(!titan_scope_yield_pinned(L, &leaf->tag));
  CHECK(mco_yield(leaf->co, &leaf->tag) == MCO_SUCCESS);
  CHECK(!titan_scope_yield_pinned(L, &current->layers[0].tag));
  TValue absent, same;
  setivalue(&absent, 123456);
  setfltvalue(&same, 10.0);  /* a distinct boxed key, raw-equal to integer 10 */
  CHECK(mco_yield(leaf->co, &absent) == MCO_INVALID_OPERATION);
  CHECK(mco_is_yieldable(leaf->co, &same));
  send_table(L, leaf, 42);
  CHECK(mco_yield(leaf->co, &same) == MCO_SUCCESS);
  CHECK(current->resumed && current->runtime.current_co == leaf->co);
  expect_table(L, leaf, 43);
  return 0;
}

/* These two plain C calls cross the independently linked provider frame. */
void coro_through(lua_State *L) {
  ++current->calls;
  lua_getglobal(L, "inside");
  lua_call(L, 0, 0);
  ++current->returns;
}
void coro_raise(lua_State *L) {
  CHECK(current->calls == 1 && current->returns == 1);
  lua_pushliteral(L, "provider fault");
  lua_error(L);
}
void coro_middle(lua_State *L) {
  lua_getglobal(L, "middle");
  lua_call(L, 0, 0);
}

static void mixed_trace(lua_State *L) {
  lua_pushcfunction(L, errorhandler);
  int handler = lua_gettop(L);
  lua_getglobal(L, "outside");
  CHECK(lua_pcall(L, 0, 0, handler) == LUA_ERRRUN);
  CHECK(!strcmp(lua_tostring(L, -1), "provider fault"));
  lua_getfield(L, LUA_REGISTRYINDEX, TITAN_BACKTRACE_KEY);
  const char *trace = lua_tostring(L, -1);
  const char *p = trace ? strstr(trace, "provider.titan:42: in provider.explode") : NULL;
  const char *q = p ? strstr(p, "middle.lua:2: in ") : NULL;
  const char *r = q ? strstr(q, "executable.titan:21: in exe.bridge") : NULL;
  if (!r || !strstr(r, "outside.lua:2: in ") || strstr(trace, "titanentry") ||
      strstr(p + 1, "provider.titan:") || strstr(r + 1, "executable.titan:")) {
    fprintf(stderr, "bad mixed trace: %s\n", trace ? trace : "<missing>");
    abort();
  }
  lua_settop(L, handler - 1);
}
static int closer(lua_State *L) {
  int id = *(int *)lua_touserdata(L, 1);
  current->events = current->events * 10 + id;
  if (id == 1) {
    CHECK(current->abandoning && titan_in_finalizer(L) && lua_gettop(L) == 1);
    return 0;
  }
  CHECK(id == 2 && !current->abandoning && lua_isstring(L, 2));
  CHECK(!strcmp(lua_tostring(L, 2), "close suspended"));
  Layer *leaf = &current->layers[LEAF];
  CHECK(mco_yield(leaf->co, &current->layers[0].tag) == MCO_SUCCESS);
  CHECK(current->abandoning && titan_in_finalizer(L));
  CHECK(receive(L, leaf) == 2);
  titan_unwind(L);
}
static int raise_close(lua_State *L) {
  for (int i = 1; i <= 2; ++i) {
    *(int *)lua_newuserdatauv(L, sizeof(int), 0) = i;
    lua_newtable(L);
    lua_pushcfunction(L, closer);
    lua_setfield(L, -2, "__close");
    lua_setmetatable(L, -2);
    lua_toclose(L, -1);
  }
  return luaL_error(L, "close suspended");
}
static void coroutine_entry(lua_State *L, Udata *module, CClosure *closure, Udata *owner) {
  Layer *layer = mco_get_user_data(current->runtime.current_co);
  CHECK(module == current->module && !closure && owner == layer->owner && L == layer->thread);
  luaL_checkstack(L, 24, "coroutine roots");
  ptrdiff_t local = savestack(L, L->top.p);
  lua_createtable(L, 1, 0);
  lua_pushinteger(L, 100 + layer->index);
  lua_rawseti(L, -2, 1);
  if (layer->index == LEAF) {
    if (current->abandon_case) {
      lua_pushcfunction(L, raise_close);
      lua_call(L, 0, 0);
      abort();
    }
    mixed_trace(L);
  } else {
    Layer *child = layer + 1;
    if (layer->index == 1 && !current->abandon_case) {
      titan_scope scope = {0};
      titan_scope_token snapshot = publish(L, &scope);
      CHECK(mco_resume(child->co, &child->tag) == MCO_SUCCESS);
      CHECK(mco_status(child->co) == MCO_SUSPENDED && !child->co->bytes_stored);
      retract(L, &scope, &snapshot);
    }
    CHECK(mco_resume(child->co, &child->tag) == MCO_SUCCESS);
    CHECK(child->thread->errorJmp == NULL && mco_status(child->co) == MCO_DEAD);
    if (current->abandoning) {
      CHECK(receive(L, child) == 2 && lua_isnil(L, -1));
      titan_unwind(L);
    }
    expect_table(L, child, 42 + child->index);
  }
  CHECK(!current->abandoning && L->top.p == restorestack(L, local) + 1);
  CHECK(lua_rawgeti(L, -1, 1) == LUA_TNUMBER && lua_tointeger(L, -1) == 100 + layer->index);
  lua_pop(L, 2);
  send_table(L, layer, 42 + layer->index);
}
static void start(mco_coro *co) {
  Layer *layer = mco_get_user_data(co);
  titan_coroutine_enter(layer->thread, uvalue(&layer->owner->uv[MODULE].uv),
                        layer->owner, co, coroutine_entry);
}
static void destroy(Run *s) {
  for (int k = LEAF; k >= 0; --k) {
    Layer *layer = &s->layers[k];
    CHECK(mco_status(layer->co) == MCO_DEAD && !layer->co->bytes_stored);
    CHECK(layer->thread->errorJmp == NULL);
    CHECK(mco_destroy(layer->co) == MCO_SUCCESS);
    layer->co = NULL;
  }
}
static int finalize(lua_State *L) {
  Run *s = current;
  Layer *outer = s->layers, *leaf = outer + LEAF;
  TValue owner = lua_totvalue(L, 1);
  CHECK(s->abandon_case && s->events == 2 && ttisfulluserdata(&owner) && uvalue(&owner) == outer->owner);
  s->abandoning = 1;
  TValue nil;
  setnilvalue(&nil);
  packet(L, leaf, &nil, 2);
  CHECK(mco_resume(outer->co, &outer->tag) == MCO_SUCCESS);
  CHECK(receive(L, outer) == 2 && lua_isnil(L, -1));
  destroy(s);
  ++s->finalized;
  return 0;
}
static void chain(Run *s, int abandon) {
  lua_State *L = s->L;
  int top = lua_gettop(L);
  s->abandon_case = abandon;
  for (int k = 0; k < LAYERS; ++k) {
    Layer *layer = &s->layers[k];
    layer->index = k;
    setivalue(&layer->tag, k + 10);
    lua_newuserdatauv(L, 0, 4);
    layer->owner = uvalue(s2v(L->top.p - 1));
    layer->thread = lua_newthread(L);
    CHECK(lua_setiuservalue(L, -2, THREAD + 1));
    titan_pushmodule(L, s->module);
    CHECK(lua_setiuservalue(L, -2, MODULE + 1));
    mco_desc desc = mco_desc_init(start, TITAN_COROUTINE_STACK_SIZE);
    desc.runtime = &s->runtime;
    desc.user_data = layer;
    CHECK(mco_create(&layer->co, &desc) == MCO_SUCCESS);
  }
  for (int k = 0; k < LEAF; ++k) CHECK(lua_setiuservalue(L, -2, CHILD + 1));
  if (abandon) {
    lua_newtable(L);
    lua_pushcfunction(L, finalize);
    lua_setfield(L, -2, "__gc");
    lua_setmetatable(L, -2);
  }
  Layer *outer = s->layers, *leaf = outer + LEAF;
  CHECK(mco_resume(outer->co, &outer->tag) == MCO_SUCCESS);
  CHECK(mco_status(outer->co) == MCO_SUSPENDED && outer->co->stacked_co == leaf->co);
  for (int k = 1; k < LAYERS; ++k) {
    Layer *layer = &s->layers[k];
    CHECK(mco_status(layer->co) == MCO_STACKED);
    CHECK(mco_resume(layer->co, &layer->tag) == MCO_NOT_SUSPENDED);
  }
  CHECK(s->calls == 1 && s->returns == (abandon ? 1 : 0) && s->runtime.current_co == NULL);
#ifdef TITAN_TARGET_BROWSER
  /* The three parked JSPI continuations must observe the next memory buffer,
  ** not the detached views that existed when mco_yield saved their stacks. */
  size_t before = __builtin_wasm_memory_size(0);
  CHECK(__builtin_wasm_memory_grow(0, 2) == before);
  CHECK(__builtin_wasm_memory_size(0) == before + 2);
#endif
  lua_gc(L, LUA_GCCOLLECT);
  for (int k = 0; k < LAYERS; ++k)
    CHECK(lua_checkstack(s->layers[k].thread, 8192));
  if (abandon) {
    CHECK(s->events == 2);
    lua_pop(L, 1);
    lua_gc(L, LUA_GCCOLLECT);
    lua_gc(L, LUA_GCCOLLECT);
    CHECK(s->events == 21 && s->finalized == 1);
  } else {
    expect_table(L, leaf, 42);
    send_table(L, leaf, 43);
    lua_gc(L, LUA_GCCOLLECT);
    s->resumed = 1;
    CHECK(mco_resume(outer->co, &outer->tag) == MCO_SUCCESS && s->returns == 1);
    expect_table(L, outer, 42);
    destroy(s);
    lua_pop(L, 1);
  }
  CHECK(lua_gettop(L) == top && s->runtime.current_co == NULL);
}
static void source(lua_State *L, const char *text, const char *file) {
  CHECK(luaL_loadbufferx(L, text, strlen(text), file, "t") == LUA_OK);
  lua_call(L, 0, 0);
}
static int run(void) {
  Run s = {0};
  current = &s;
  lua_State *L = s.L = luaL_newstate();
  CHECK(L != NULL && LUA_VERSION_RELEASE_NUM == 50501);
  luaL_requiref(L, LUA_COLIBNAME, luaopen_coroutine, 1);
  lua_pop(L, 1);
  int fresh;
  s.module = titan_runtime_begin(L, &view, symbols, sizeof(TitanModuleData), 0, &fresh);
  CHECK(fresh);
  CHECK(titan_runtime_publish(L, &view, s.module) == s.module);
  titan_scope_enable_switch(L, &s.runtime);
  lua_pushcfunction(L, scopes);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_OK);
  CHECK(lua_gettop(L) == 0);
  titan_backtrace_on_open(L, titan_cast_func(const void *, provider));
  lua_newtable(L);
  lua_pushliteral(L, "exe.bridge"); lua_setfield(L, -2, "exe_bridge_titan");
  lua_pushliteral(L, "provider.explode"); lua_setfield(L, -2, "provider_explode_titan");
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_NAMES_KEY);
#ifdef TITAN_TARGET_BROWSER
  lua_newtable(L);
  lua_pushcfunction(L, exe_titanentry_lua); lua_pushboolean(L, 1); lua_rawset(L, -3);
  lua_pushcfunction(L, provider); lua_pushboolean(L, 1); lua_rawset(L, -3);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_ENTRIES_KEY);
#endif
  lua_pushcfunction(L, park); lua_setglobal(L, "park");
  lua_pushcfunction(L, provider); lua_setglobal(L, "provider");
  lua_pushcfunction(L, exe_titanentry_lua); lua_setglobal(L, "executable");
  source(L, "function outside()\n executable()\nend", "@outside.lua");
  source(L, "function middle()\n provider()\nend", "@middle.lua");
  source(L, "function inside()\n park()\nend", "@inside.lua");
  titan_scope_token token = publish(L, &s.root_scope);
  chain(&s, 0);
  chain(&s, 1);
  retract(L, &s.root_scope, &token);
  CHECK(!lua_gettop(L));
  printf("ABI 3: %d scope bodies; nested C limit, rollback, three stacks, mixed trace and suspended close passed\n", s.callbacks);
  fflush(stdout);
  lua_close(L);
  current = NULL;
  return 0;
}
#ifdef TITAN_TARGET_BROWSER
__attribute__((export_name("titan_browser_trace_identity")))
const char *identity(void) {
  return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
}
__attribute__((export_name("titan_browser_entry")))
int entry(uint64_t id) { CHECK(id == 1); provider = provider_titanentry_lua; return run(); }
#else
int main(int argc, char **argv) {
  CHECK(argc == 2);
  void *image = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL | RTLD_NODELETE);
  if (!image) { fprintf(stderr, "%s\n", dlerror()); return 1; }
  provider = titan_cast_func(lua_CFunction, dlsym(image, "provider_titanentry_lua"));
  CHECK(provider);
  int status = run();
  CHECK(dlclose(image) == 0);
  return status;
}
#endif
