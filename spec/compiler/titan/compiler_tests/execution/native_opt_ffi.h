#ifndef TITAN_TEST_NATIVE_OPT_FFI_H
#define TITAN_TEST_NATIVE_OPT_FFI_H

typedef unsigned long long optional_wide_t;
static long double optional_precise(void) {
  return 1.0L + 1.0e-18L;
}

#endif
