typedef struct ffi_inner { int x; } ffi_inner;
typedef struct ffi_outer {
    ffi_inner inner;
    int values[2];
    ffi_inner *pointer_field;
    ffi_inner *pointer_array[2];
} ffi_outer;
extern ffi_outer ffi_global;
extern ffi_outer ffi_array[2];
extern ffi_outer *ffi_pointer;
extern ffi_outer ffi_make_outer(void);
extern ffi_outer *ffi_make_pointer(void);
