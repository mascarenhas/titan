#ifndef OPTIONAL_STRINGS_H
#define OPTIONAL_STRINGS_H

#include <stddef.h>
#include <string.h>

typedef struct os_desc { const char *title; } os_desc;

static size_t os_length(const char *s) { return strlen(s); }
static int os_first(const void *p) { return ((const unsigned char *)p)[0]; }
static size_t os_title_length(const os_desc *desc) { return strlen(desc->title); }

#endif
