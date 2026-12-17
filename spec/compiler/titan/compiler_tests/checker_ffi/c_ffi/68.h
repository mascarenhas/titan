typedef struct ffi_undef_leaf {
    int value;
} ffi_undef_leaf;
typedef struct ffi_undef_nested {
    ffi_undef_leaf leaf;
} ffi_undef_nested;
typedef struct ffi_undef_record {
    ffi_undef_nested nested;
    int projected;
} ffi_undef_record;
static ffi_undef_record ffi_undef_value = { { { 7 } }, 99 };
