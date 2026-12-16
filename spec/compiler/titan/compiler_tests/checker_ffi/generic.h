typedef int ffi_int;
typedef enum ffi_wide {
    FFI_WIDE = 18446744073709551615ULL
} ffi_wide;
typedef ffi_wide (*ffi_callback)(ffi_wide);
static ffi_wide ffi_identity(ffi_wide value) { return value; }
static ffi_int ffi_add1(ffi_int value) { return value + 1; }
