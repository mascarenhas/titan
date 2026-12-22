#ifndef CHECKER_FLEXIBLE_H
#define CHECKER_FLEXIBLE_H

#include <stdint.h>

typedef struct flex_item { int v; } flex_item;
typedef struct flex_items { int count; flex_item items[]; } flex_items;
typedef struct flex_wide { int count; int64_t items[]; } flex_wide;

#define FLEX_COUNT 4
#define FLEX_ZERO 0
#define FLEX_BIG 4611686018427387904LL

void flex_take(int64_t *items);

#endif
