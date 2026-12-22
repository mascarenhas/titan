typedef struct ffi_struct { int value; } ffi_struct;
typedef union ffi_union {
    int integer_value;
    double number;
} ffi_union;
typedef int ffi_values[2];
typedef int (*ffi_callback)(int);
