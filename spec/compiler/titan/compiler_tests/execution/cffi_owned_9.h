typedef void *ffi_void_pointer;
typedef int (*ffi_callback_pointer)(int);

static int ffi_same_identity(
    const void *left,
    const void *right
) {
    return left == right;
}

static int ffi_present_after(
    const void *pointer,
    int marker
) {
    return pointer != 0 ? marker : 0;
}

static int ffi_increment(int value) {
    return value + 1;
}

static ffi_callback_pointer ffi_get_callback(void) {
    return ffi_increment;
}
