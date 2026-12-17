typedef struct ffi_inner { int x; } ffi_inner;
typedef union ffi_payload { int x; float y; } ffi_payload;
typedef struct ffi_outer {
    ffi_inner inner;
    int values[2];
} ffi_outer;
extern ffi_outer ffi_make_outer(void);
extern ffi_payload ffi_make_payload(void);
