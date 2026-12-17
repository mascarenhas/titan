    typedef int (*ffi_macro_callback)(int);
    typedef long ffi_macro_long;
    typedef double ffi_macro_double;
    typedef int *ffi_macro_int_ptr;
    typedef int ffi_macro_array[4];

    static int ffi_macro_value = 9;

    static int ffi_macro_add5(int value) {
        return value + 5;
    }

    static int ffi_macro_add7(int value) {
        return value + 7;
    }

    #define FFI_TYPEDEF_CALLBACK \
        ((ffi_macro_callback) ffi_macro_add5)
    #define FFI_DIRECT_CALLBACK \
        ((int (*)(int)) ffi_macro_add7)
    #define FFI_CAST_INT ((long) 41)
    #define FFI_CAST_DOUBLE ((double) 1.5)
    #define FFI_CAST_POINTER ((int *) &ffi_macro_value)
    #define FFI_VOID_CAST ((void) 0)
    #define FFI_ARRAY_CAST ((ffi_macro_array) 0)
