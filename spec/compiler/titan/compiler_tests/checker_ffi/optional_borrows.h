#ifndef CHECKER_OPTIONAL_BORROWS_H
#define CHECKER_OPTIONAL_BORROWS_H

#include <stddef.h>

typedef struct ob_desc { const char *title; } ob_desc;

size_t ob_length(const char *s);
int ob_first(const void *p);
int ob_take(int *p);

#endif
