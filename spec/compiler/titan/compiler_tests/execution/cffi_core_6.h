enum ffi_tagged_enum {
    FFI_TAGGED_ZERO = 0,
    FFI_TAGGED_ONE = 1
};
typedef enum { FFI_HIGH_ZERO = 0,
               FFI_HIGH_ONE = 1,
               FFI_HIGH_VALUE = 0xffffffffU } ffi_high_enum;
static ffi_high_enum ffi_high_take(ffi_high_enum value) {
    return value;
}
static const enum { FFI_CONST_ZERO = 0,
                    FFI_CONST_ONE = 1 }
    ffi_const_enum_object = FFI_CONST_ONE;
static volatile enum { FFI_VOLATILE_ZERO = 0,
                       FFI_VOLATILE_ONE = 1 }
    ffi_volatile_enum_object = FFI_VOLATILE_ONE;
static const enum { FFI_SHARED_A = 1, FFI_SHARED_B = 2 }
    ffi_shared_enum_left = FFI_SHARED_A,
    ffi_shared_enum_right = FFI_SHARED_B;
typedef enum { FFI_WIDE_ZERO = 0,
               FFI_WIDE_HIGH = 0x8000000000000000ULL }
    ffi_wide_enum;
