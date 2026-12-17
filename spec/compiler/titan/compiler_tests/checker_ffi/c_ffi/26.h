typedef enum { FFI_PTR_ZERO = 0,
               FFI_PTR_WIDE = 0x8000000000000000ULL }
    ffi_pointer_wide_enum;
typedef enum { FFI_OWNER_A = 1 } ffi_owner_a;
typedef enum { FFI_OWNER_B = 2 } ffi_owner_b;
static ffi_owner_b ffi_take_b(ffi_owner_b value) {
    return value;
}
static int ffi_take_int(int value) { return value; }
static int ffi_prototype_pointer(enum ffi_local_tag *value) {
    return value == 0;
}
typedef int (*ffi_prototype_callback)(
    enum ffi_callback_local_tag *value);
static ffi_prototype_callback ffi_get_prototype_callback(void) {
    return 0;
}
