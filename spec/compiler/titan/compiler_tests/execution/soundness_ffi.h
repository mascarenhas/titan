#ifndef TITAN_TEST_SOUNDNESS_FFI_H
#define TITAN_TEST_SOUNDNESS_FFI_H

#include "titan/ffi.h"
#include <float.h>
#include <limits.h>
#include <math.h>

typedef signed char ts_i8;
typedef unsigned char ts_u8;
typedef _Bool ts_bool;
typedef int ts_int;
typedef unsigned long long ts_ull;
typedef float ts_float;
typedef double ts_double;
typedef long double ts_long_double;

static int ts_numeric_mutations = 0;

static inline void ts_take_i8(ts_i8 v) {
  (void)v;
  ts_numeric_mutations++;
}

static inline int ts_mutation_count(void) {
  return ts_numeric_mutations;
}

static inline void ts_reset_mutations(void) {
  ts_numeric_mutations = 0;
}

static inline ts_ull ts_ull_max(void) { return ULLONG_MAX; }
static inline ts_double ts_double_max(void) { return DBL_MAX; }
static inline ts_double ts_double_inf(void) { return INFINITY; }
static inline ts_double ts_double_nan(void) { return NAN; }
static inline ts_float ts_float_inf(void) { return INFINITY; }
static inline ts_float ts_float_nan(void) { return NAN; }
static inline ts_long_double ts_long_double_inf(void) { return INFINITY; }

#if defined(__SIZEOF_INT128__)
typedef unsigned __int128 ts_u128;
static inline ts_u128 ts_u128_max(void) { return ~(ts_u128)0; }
#endif

#endif
