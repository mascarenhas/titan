typedef struct ffi_pair {
    int left;
    int right;
} ffi_pair;

static void ffi_advance_pair(ffi_pair **cursor, int step) {
    *cursor = *cursor + step;
}

static void ffi_repoint_pair(
    ffi_pair **cursor,
    ffi_pair *target
) {
    *cursor = target;
}
