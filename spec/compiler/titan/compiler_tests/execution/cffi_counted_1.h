#include <stddef.h>
#include <string.h>
#include "lua.h"

static lua_Alloc moving_saved_alloc = NULL;
static void *moving_saved_ud = NULL;

static void *moving_alloc(void *ud, void *ptr, size_t osize, size_t nsize) {
    void *fresh;
    (void)ud;
    if (ptr == NULL || nsize == 0)
        return moving_saved_alloc(moving_saved_ud, ptr, osize, nsize);
    fresh = moving_saved_alloc(moving_saved_ud, NULL, 0, nsize);
    if (fresh == NULL)
        return NULL;
    memcpy(fresh, ptr, osize < nsize ? osize : nsize);
    moving_saved_alloc(moving_saved_ud, ptr, osize, 0);
    return fresh;
}

static void moving_arm(lua_State *L) {
    if (moving_saved_alloc == NULL) {
        moving_saved_alloc = lua_getallocf(L, &moving_saved_ud);
        lua_setallocf(L, moving_alloc, NULL);
    }
}

static void moving_disarm(lua_State *L) {
    if (moving_saved_alloc != NULL) {
        lua_setallocf(L, moving_saved_alloc, moving_saved_ud);
        moving_saved_alloc = NULL;
        moving_saved_ud = NULL;
    }
}
