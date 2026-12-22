typedef struct ffi_source { int value; } ffi_source;
typedef struct ffi_target { int value; } ffi_target;

static ffi_source ffi_make_source(void) {
    ffi_source source = { 77 };
    return source;
}
static int ffi_read_target(ffi_target *target) {
    return target->value;
}
