enum ffi_typedef_context_tag { FFI_TYPEDEF_CONTEXT_VALUE = 17 };
typedef enum ffi_typedef_context_tag ffi_typedef_context;
static ffi_typedef_context ffi_typedef_context_get(void) {
    return FFI_TYPEDEF_CONTEXT_VALUE;
}
#define ffi_typedef_context_tag ffi_typedef_context_shadow
