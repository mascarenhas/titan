typedef int ffi_config_int;
typedef struct ffi_config_nested {
    ffi_config_int value;
} ffi_config_nested;
typedef struct ffi_config_item {
    ffi_config_nested nested;
} ffi_config_item;
