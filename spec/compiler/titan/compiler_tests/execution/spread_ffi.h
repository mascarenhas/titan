#ifndef TITAN_TEST_SPREAD_FFI_H
#define TITAN_TEST_SPREAD_FFI_H

typedef int ffi_spread_int;
typedef int (*ffi_spread_binary)(int, int);
typedef struct ffi_spread_box {
  int value;
} ffi_spread_box;

static inline int ffi_spread_join(int left, int right) {
  return left * 10 + right;
}

static inline ffi_spread_binary ffi_spread_choose(void) {
  return ffi_spread_join;
}

static inline int ffi_spread_fill(ffi_spread_box *box, int left, int right) {
  box->value = left * 10 + right;
  return box->value;
}

#endif
