typedef void (*ffi_mutable_callback)(int *);
typedef void (*ffi_const_callback)(const int *);
typedef ffi_mutable_callback *ffi_mutable_callback_pointer;
typedef ffi_const_callback *ffi_const_callback_pointer;

static ffi_mutable_callback ffi_mutable_slot = 0;

static ffi_mutable_callback_pointer
ffi_get_mutable_pointer(void) {
    return &ffi_mutable_slot;
}

static int ffi_accept_const_pointer(
    ffi_const_callback_pointer pointer
) {
    return pointer != 0;
}
