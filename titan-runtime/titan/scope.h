#ifndef TITAN_SCOPE_H
#define TITAN_SCOPE_H
#include <stdint.h>
typedef struct titan_scope_token {
    uintptr_t scope;
    const void *owner;
    uint64_t domain_id;
    uint64_t publication_id;
} titan_scope_token;
typedef struct titan_scope {
    titan_scope_token token;
} titan_scope;
#endif
