enum ffi_context_tag { FFI_CONTEXT_VALUE = 7 };
typedef enum ffi_context_tag ffi_context_typedef;
static ffi_context_typedef ffi_context_typedef_value(void) {
    return FFI_CONTEXT_VALUE;
}
static enum ffi_context_tag ffi_context_tag_value(void) {
    return FFI_CONTEXT_VALUE;
}
