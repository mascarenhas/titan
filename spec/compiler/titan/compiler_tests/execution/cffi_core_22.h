typedef struct ffi_rescan_leaf {
    int value;
} ffi_rescan_leaf;
typedef struct ffi_rescan_nested {
    ffi_rescan_leaf leaf;
} ffi_rescan_nested;
typedef struct ffi_rescan_other {
    int leaf;
} ffi_rescan_other;
typedef struct ffi_rescan_record {
    ffi_rescan_nested nested;
    ffi_rescan_other other;
} ffi_rescan_record;
static ffi_rescan_record ffi_rescan_value = {
    { { 7 } }, { 23 }
};
