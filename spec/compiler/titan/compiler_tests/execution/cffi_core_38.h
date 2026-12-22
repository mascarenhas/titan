typedef int (*ffi_callback)(int);

static int ffi_add1(int x) {
    return x + 1;
}

static int ffi_apply(ffi_callback cb, int x) {
    return cb(x) + 3;
}

static ffi_callback ffi_choose(void) {
    return ffi_add1;
}
