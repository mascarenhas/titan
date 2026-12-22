#include <stdarg.h>
typedef struct ffi_source { int value; } ffi_source;
typedef struct ffi_target { int value; } ffi_target;

static ffi_source ffi_make_source(int value) {
    ffi_source source = { value };
    return source;
}
static int ffi_read_target(ffi_target *target) {
    return target->value;
}
static int ffi_read_vararg(int tag, ...) {
    va_list args;
    ffi_target *target;
    va_start(args, tag);
    target = va_arg(args, ffi_target *);
    va_end(args);
    return target->value;
}
