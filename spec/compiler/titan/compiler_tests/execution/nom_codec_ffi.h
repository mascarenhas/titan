#ifndef TITAN_SPEC_NOM_CODEC_FFI_H
#define TITAN_SPEC_NOM_CODEC_FFI_H

#include <stdint.h>
#include "titan/ffi.h"
#include "transfer.h"

typedef int32_t nc_fast_i32_4[4];

static int nc_handoff_valid(lua_State *L, const TValue *fn) {
#ifdef TITAN_BUILD_ABI3
  return titan_codec_handoff_valid(L, *fn);
#else
  (void)L;
  return titan_codec_handoff_valid(*fn);
#endif
}

static int nc_handoff_invoke(lua_State *L, const TValue *fn,
                             const TValue *a, const TValue *b,
                             const TValue *c, const TValue *d,
                             TValue *out) {
#ifdef TITAN_BUILD_ABI3
  if (!titan_codec_handoff_valid(L, *fn)) return 0;
  CClosure *closure = clCvalue(fn);
  TitanCodecHandoffEntry entry = titan_cast_func(
      TitanCodecHandoffEntry, pvalue(&closure->upvalue[2]));
  TValue va = *a, vb = *b, vc = *c, vd = *d, res;
  entry(L, uvalue(&closure->upvalue[0]), closure, &va, &vb, &vc, &vd, &res);
  *out = res;
  return 1;
#else
  CClosure *closure = titan_codec_handoff_closure(fn);
  if (closure == NULL || !titan_codec_handoff_valid(*fn)) return 0;
  TitanCodecHandoffEntry entry = titan_cast_func(
      TitanCodecHandoffEntry, pvalue(&closure->upvalue[2]));
  *out = entry(L, uvalue(&closure->upvalue[0]), closure, *a, *b, *c, *d);
  return 1;
#endif
}

#endif
