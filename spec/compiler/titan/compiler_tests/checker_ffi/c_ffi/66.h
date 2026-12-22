typedef struct ffi_final_inner {
    int leaf;
} ffi_final_inner;
typedef struct ffi_final_record {
    ffi_final_inner nested;
    ffi_final_inner projected;
} ffi_final_record;
static ffi_final_record ffi_final_value = { { 7 }, { 99 } };
