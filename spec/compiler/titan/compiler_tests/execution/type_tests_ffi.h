#ifndef TITAN_TEST_TYPE_TESTS_FFI_H
#define TITAN_TEST_TYPE_TESTS_FFI_H

#include "titan/ffi.h"

typedef int tt_integer;
typedef double tt_float;
typedef void *tt_pointer;

static int tt_anchor_var = 7;

static char *tt_maybe_string(int present) {
  return present ? (char *)"present" : (char *)0;
}

static void *tt_sample_ptr(void) {
  return (void *)&tt_anchor_var;
}

typedef struct tt_pair {
  int first;
  int second;
} tt_pair;

typedef union tt_number {
  int integer;
  double floating;
} tt_number;

static tt_pair tt_pair_value(void) {
  tt_pair pair = {1, 2};
  return pair;
}

static tt_number tt_number_value(void) {
  tt_number number;
  number.integer = 3;
  return number;
}

#endif
