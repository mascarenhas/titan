#ifndef TITAN_EXEC_ADJ_WRAPPERS_RUNTIME_H
#define TITAN_EXEC_ADJ_WRAPPERS_RUNTIME_H

typedef void *adj_wrapper_pointer;

static inline int adj_wrapper_is_null(adj_wrapper_pointer pointer) {
    return pointer == 0;
}

#endif
