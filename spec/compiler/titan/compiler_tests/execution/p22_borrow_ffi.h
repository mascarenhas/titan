#ifndef TITAN_TEST_P22_BORROW_FFI_H
#define TITAN_TEST_P22_BORROW_FFI_H

#include <stddef.h>
#include <string.h>

typedef struct P22BorrowBox {
  int value;
  int tag;
  int arr[4];
} P22BorrowBox;

typedef const char *p22_cstr_t;

static int p22_borrow_deferred_val = 0;

static void p22_borrow_defer_touch(P22BorrowBox *b) {
  p22_borrow_deferred_val = b ? b->value : -999;
}

static int p22_borrow_get_deferred(void) {
  return p22_borrow_deferred_val;
}

static int p22_borrow_check_cstr(p22_cstr_t s) {
  return (s != NULL && strcmp(s, "p22_live") == 0) ? 1 : 0;
}

static int p22_borrow_ptr_nonnull(const void *p) {
  return p != NULL ? 1 : 0;
}

static int p22_borrow_arr_sum(const int *a) {
  return a ? (a[0] + a[1] + a[2] + a[3]) : -1;
}

#endif
