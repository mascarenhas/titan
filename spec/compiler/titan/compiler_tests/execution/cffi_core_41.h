typedef const int (*ffi_qualified_callback)(void);

static const int ffi_qualified_answer(void) {
    return 42;
}

static ffi_qualified_callback ffi_choose_qualified(void) {
    return ffi_qualified_answer;
}

static int ffi_apply_qualified(
        ffi_qualified_callback callback) {
    return callback();
}
