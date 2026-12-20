typedef enum { FFI_WARN_NEG = -1,
               FFI_WARN_POS = 1 } ffi_warn_enum;
enum { FFI_WARN_FIT = 0x7fffffffffffffffULL };
static const enum { FFI_WARN_CONST_ZERO = 0,
                    FFI_WARN_CONST_ONE = 1 }
    ffi_warn_const_object = FFI_WARN_CONST_ONE;
