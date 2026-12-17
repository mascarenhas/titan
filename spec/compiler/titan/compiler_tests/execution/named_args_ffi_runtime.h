#ifndef TITAN_NAMED_ARGS_FFI_RUNTIME_H
#define TITAN_NAMED_ARGS_FFI_RUNTIME_H

#include <lua.h>
#include <lauxlib.h>
#include <lobject.h>
#include <lstate.h>

static void na_ffi_collect(lua_State *state) {
  lua_gc(state, LUA_GCCOLLECT, 0);
}

struct ffi_node;
typedef int type;
typedef struct ffi_keyword_holder {
  type when;
} ffi_keyword_holder;

static int na_ffi_trace_value = 0;
static type repeat = 7;

static void na_ffi_reset(void) { na_ffi_trace_value = 0; }
static int na_ffi_mark(int digit) {
  na_ffi_trace_value = na_ffi_trace_value * 10 + digit;
  return digit;
}
static int na_ffi_trace(void) { return na_ffi_trace_value; }
static int na_ffi_pack(int first, int second, int third) {
  return first * 100 + second * 10 + third;
}
static double na_ffi_convert(double floating, int integral) {
  return floating * 100.0 + integral;
}
static int na_ffi_zero(void) { return 7; }
static int na_ffi_when(int when) { return when + 1; }
static type when(type when) { return when; }
static int na_ffi_nullable(struct ffi_node *optional, int required) {
  return optional == 0 ? required : -1;
}

typedef int ffi_int;
static void na_ffi_write(ffi_int *out, int new_value) { *out = new_value; }

#endif
