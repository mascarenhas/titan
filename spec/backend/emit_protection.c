/* Hostile callbacks below real emitted frames: move the stack, fail every
 * allocation at an error landing, replace a throw in __close, and abandon
 * both a live invocation and one already closing an errored Lua frame. */
#include "titan.h"
#include "minicoro.h"
#include <lualib.h>
#include <stdlib.h>
#include <string.h>

extern int luaopen_fixture(lua_State *L);
extern void *fixture_symbols(const char *name);
#define EXPECT(c) do { if (!(c)) { fprintf(stderr, "emit protection:%d: %s\n", __LINE__, #c); abort(); } } while (0)

typedef enum { REPLACE, OOM, BODY, CLOSING } Mode;
typedef struct {
    Mode mode;
    lua_State *thread;
    mco_coro *co;
    TValue tag;
    int closed, denied, fail, finalizing;
} Probe;

static void *allocate(void *context, void *old, size_t before, size_t bytes) {
    Probe *p = context;
    if (!bytes) { free(old); return NULL; }
    if (p->fail && (!old || bytes > before)) { ++p->denied; return NULL; }
    void *next = malloc(bytes);
    if (next && old) { memcpy(next, old, before < bytes ? before : bytes); free(old); }
    return next;
}

static Probe *probe(lua_State *L) {
    void *context;
    lua_getallocf(L, &context);
    return context;
}

static void suspend(lua_State *L) {
    Probe *p = probe(L);
    EXPECT(mco_yield(p->co, &p->tag) == MCO_SUCCESS);
    EXPECT(p->finalizing && titan_in_finalizer(L));
    titan_unwind(L);
}

static int close_frame(lua_State *L) {
    Probe *p = probe(L);
    ++p->closed;
    if (p->mode == BODY) {
        EXPECT(lua_gettop(L) == 1 && p->finalizing);
    } else if (p->mode == CLOSING) {
        EXPECT(lua_type(L, 2) == LUA_TSTRING);
        suspend(L);
    } else if (p->mode == REPLACE) {
        lua_pushliteral(L, "replacement");
        return lua_error(L);
    } else {
        EXPECT(p->fail && !lua_checkstack(L, 100000));
    }
    return 0;
}

static int fail_lookup(lua_State *L) {
    Probe *p = probe(L);
    lua_newuserdatauv(L, 1, 0);
    lua_newtable(L);
    lua_pushcfunction(L, close_frame);
    lua_setfield(L, -2, "__close");
    lua_setmetatable(L, -2);
    lua_toclose(L, -1);
    uintptr_t previous = (uintptr_t)L->stack.p;
    luaL_checkstack(L, 12000, "moving the protected stack");
    EXPECT((uintptr_t)L->stack.p != previous);
    lua_gc(L, LUA_GCCOLLECT);
    if (p->mode == BODY) suspend(L);
    if (p->mode == OOM) {
        static const char bytes[4096] = {0};
        p->fail = 1;
        lua_pushlstring(L, bytes, sizeof(bytes));
        abort();
    }
    lua_pushliteral(L, "original");
    return lua_error(L);
}

static void enter(lua_State *T, Udata *module, CClosure *closure, Udata *owner) {
    (void)module; (void)closure; (void)owner;
    lua_getglobal(T, "attempt");
    lua_call(T, 0, 1);
    abort();  /* abandonment is not an ordinary exception or return */
}

static void start(mco_coro *co) {
    Probe *p = mco_get_user_data(co);
    titan_coroutine_enter(p->thread, NULL, NULL, co, enter);
}

static int finalize(lua_State *L) {
    Probe *p = probe(L);
    p->finalizing = 1;
    EXPECT(mco_resume(p->co, &p->tag) == MCO_SUCCESS);
    EXPECT(mco_status(p->co) == MCO_DEAD && p->thread->errorJmp == NULL);
    int flag;
    TValue payload;
    EXPECT(mco_pop(p->co, &flag, sizeof(flag)) == MCO_SUCCESS && flag == 2);
    EXPECT(mco_pop(p->co, &payload, sizeof(payload)) == MCO_SUCCESS && ttisnil(&payload));
    EXPECT(mco_destroy(p->co) == MCO_SUCCESS);
    p->co = NULL;
    return 0;
}

void check_protection(void) {
    for (int mode = REPLACE; mode <= CLOSING; ++mode) {
        Probe p = {.mode = (Mode)mode};
        lua_State *L = lua_newstate(allocate, &p, 42);
        EXPECT(L);
        luaL_openlibs(L);
        titan_module_preload(L, "fixture", 7, luaopen_fixture, fixture_symbols);
        lua_pushcfunction(L, fail_lookup);
        lua_setglobal(L, "fail_lookup");
        EXPECT(luaL_dostring(L,
            "local f = require('fixture'); local map = setmetatable({}, {__index=fail_lookup})\n"
            "cell = f.Cell('stable',0); function attempt() return f.guarded_map(cell,map) end") == LUA_OK);
        if (mode == REPLACE || mode == OOM) {
            lua_getglobal(L, "attempt");
            int status = lua_pcall(L, 0, 1, 0);
            p.fail = 0;
            EXPECT(status == LUA_OK && lua_tointeger(L, -1) == 42);
            if (mode == OOM) EXPECT(p.denied >= 2);
            lua_pop(L, 1);
        } else {
            lua_newuserdatauv(L, 0, 1);
            p.thread = lua_newthread(L);
            EXPECT(lua_setiuservalue(L, -2, 1));
            lua_newtable(L);
            lua_pushcfunction(L, finalize);
            lua_setfield(L, -2, "__gc");
            lua_setmetatable(L, -2);
            mco_desc desc = mco_desc_init(start, TITAN_COROUTINE_STACK_SIZE);
            desc.user_data = &p;
            setnilvalue(&p.tag);
            EXPECT(mco_create(&p.co, &desc) == MCO_SUCCESS);
            EXPECT(mco_resume(p.co, &p.tag) == MCO_SUCCESS && mco_status(p.co) == MCO_SUSPENDED);
            lua_pop(L, 1);
            lua_gc(L, LUA_GCCOLLECT);
            lua_gc(L, LUA_GCCOLLECT);
            EXPECT(!p.co && p.finalizing);
        }
        EXPECT(p.closed == 1);
        lua_getglobal(L, "cell");
        lua_getfield(L, -1, "count");
        EXPECT(lua_tointeger(L, -1) == (mode < BODY ? 42 : 2));
        lua_getfield(L, -2, "text");
        if (mode == REPLACE) EXPECT(!strcmp(lua_tostring(L, -1), "replacement"));
        if (mode == OOM) EXPECT(!strcmp(lua_tostring(L, -1), "not enough memory"));
        if (mode >= BODY) EXPECT(!strcmp(lua_tostring(L, -1), "stable"));
        lua_close(L);
    }
}
