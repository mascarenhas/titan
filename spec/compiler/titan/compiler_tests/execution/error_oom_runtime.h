#ifndef TITAN_EXEC_ERROR_OOM_RUNTIME_H
#define TITAN_EXEC_ERROR_OOM_RUNTIME_H

#include <stddef.h>
#include "lua.h"

/* Declared with weak-style single-header backing inside one defining module
 * (error_oom_mod.titan) so sustained-OOM state is shared cleanly across all
 * functions in error_oom_mod without cross-TU static duplication. */
static lua_Alloc titan_oom_saved_alloc = NULL;
static void *titan_oom_saved_ud = NULL;
static int titan_oom_entered = 0;
static int titan_oom_markers = 0;
static int titan_oom_trace = 0;
static int titan_oom_denied = 0;

static void *titan_oom_deny_alloc(
    void *ud, void *ptr, size_t osize, size_t nsize) {
  (void)ud;
  if (nsize == 0) {
    return titan_oom_saved_alloc(titan_oom_saved_ud, ptr, osize, 0);
  }
  if (ptr != NULL && nsize <= osize) {
    return titan_oom_saved_alloc(titan_oom_saved_ud, ptr, osize, nsize);
  }
  titan_oom_denied++;
  return NULL;
}

static inline void titan_oom_reset(lua_State *L) {
  if (titan_oom_saved_alloc != NULL) {
    lua_setallocf(L, titan_oom_saved_alloc, titan_oom_saved_ud);
    titan_oom_saved_alloc = NULL;
    titan_oom_saved_ud = NULL;
  }
  titan_oom_entered = 0;
  titan_oom_markers = 0;
  titan_oom_trace = 0;
  titan_oom_denied = 0;
}

static inline void titan_oom_restore(lua_State *L) {
  if (titan_oom_saved_alloc != NULL) {
    lua_setallocf(L, titan_oom_saved_alloc, titan_oom_saved_ud);
    titan_oom_saved_alloc = NULL;
    titan_oom_saved_ud = NULL;
  }
}

static inline void titan_oom_step(int step, int bit) {
  titan_oom_markers |= bit;
  titan_oom_trace = titan_oom_trace * 10 + step;
}

static inline int titan_oom_is_armed(void) {
  return titan_oom_saved_alloc != NULL ? 1 : 0;
}

static inline int titan_oom_get_entered(void) { return titan_oom_entered; }
static inline int titan_oom_get_markers(void) { return titan_oom_markers; }
static inline int titan_oom_get_trace(void) { return titan_oom_trace; }
static inline int titan_oom_get_denied(void) { return titan_oom_denied; }

static inline void titan_oom_arm_and_fail_long_string(lua_State *L, int salt) {
  char buf[256];
  size_t i;
  for (i = 0; i < sizeof(buf); i++) {
    buf[i] = (char)('a' + (int)((i + (unsigned)salt) % 23));
  }
  titan_oom_entered = 1;
  if (titan_oom_saved_alloc == NULL) {
    titan_oom_saved_alloc = lua_getallocf(L, &titan_oom_saved_ud);
    lua_setallocf(L, titan_oom_deny_alloc, NULL);
  }
  lua_pushlstring(L, buf, sizeof(buf));
  lua_pop(L, 1);
}

#endif
