typedef int ffi_int;

typedef struct ffi_item {
    int value;
} ffi_item;
typedef struct ffi_tail { int count; int items[]; } ffi_tail;
#define FFI_COUNT 3
