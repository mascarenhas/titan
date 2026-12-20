#ifndef CHECKER_POINTER_DECISIONS_H
#define CHECKER_POINTER_DECISIONS_H

struct pd_item { int value; };

typedef const int *pd_const_int;
typedef volatile pd_const_int *pd_cells;
typedef const struct pd_item *pd_items;

#endif
