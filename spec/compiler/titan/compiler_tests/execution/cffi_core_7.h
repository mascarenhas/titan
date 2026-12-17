typedef enum { FFI_SHORT_NEG = -1,
               FFI_SHORT_MAX = 127 } ffi_short_enum;
static inline ffi_short_enum ffi_short_take(ffi_short_enum value) {
    return value;
}
typedef ffi_short_enum (*ffi_short_callback)(ffi_short_enum);
static inline ffi_short_callback ffi_short_pointer(void) {
    return ffi_short_take;
}
typedef enum { FFI_USHORT_ZERO = 0,
               FFI_USHORT_MAX = 255 } ffi_ushort_enum;
static inline ffi_ushort_enum ffi_ushort_take(
    ffi_ushort_enum value) {
    return value;
}
