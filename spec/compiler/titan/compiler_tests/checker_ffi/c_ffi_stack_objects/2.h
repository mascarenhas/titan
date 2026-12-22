#include <lobject.h>

typedef struct ffi_value_holder {
    TValue value;
} ffi_value_holder;

typedef struct ffi_owner_holder {
    Udata *owner;
} ffi_owner_holder;
