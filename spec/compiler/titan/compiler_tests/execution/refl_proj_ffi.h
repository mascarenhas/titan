#ifndef TITAN_TEST_REFL_PROJ_FFI_H
#define TITAN_TEST_REFL_PROJ_FFI_H

static inline long double rp_precise_long_double(void) {
  return 0x1.000000000000001p0L;
}

typedef int *const rp_const_pointer;

typedef struct rp_qualified {
  int before;
  const unsigned int first : 3;
  const signed int second : 4;
  unsigned int third : 5;
  int after;
  rp_const_pointer pointer;
  int row[2];
} rp_qualified;

static inline rp_qualified rp_make_qualified(void) {
  rp_qualified result = {23, 5, -3, 19, 29, 0, {31, 37}};
  return result;
}

#endif
