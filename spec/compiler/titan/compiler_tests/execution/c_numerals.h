#ifndef C_NUMERALS_H
#define C_NUMERALS_H

#include <stdarg.h>

typedef struct cn_box { int arr[2]; } cn_box;

static const cn_box cn_seed = { { 7, 8 } };

static int cn_first(int n, ...) {
  va_list ap;
  va_start(ap, n);
  const int *items = va_arg(ap, const int *);
  va_end(ap);
  return items[0];
}

#endif
