#ifndef CHECKER_VARIADIC_ARRAYS_H
#define CHECKER_VARIADIC_ARRAYS_H

typedef struct va_box { int arr[2]; } va_box;
typedef struct va_flex { int n; int items[]; } va_flex;

int va_first(int n, ...);

#endif
