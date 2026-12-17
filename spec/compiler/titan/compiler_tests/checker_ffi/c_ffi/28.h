enum ffi_forward_enum {
    FFI_FORWARD_ZERO = 0,
    FFI_FORWARD_ONE = 1
};
typedef enum ffi_forward_enum ffi_forward_enum;
static ffi_forward_enum ffi_forward_take(
    ffi_forward_enum value) {
    return value;
}
