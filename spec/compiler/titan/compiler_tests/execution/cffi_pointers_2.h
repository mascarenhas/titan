typedef struct ffi_source { int value; } ffi_source;
typedef struct ffi_target { int value; } ffi_target;
static ffi_source ffi_sources[2] = {{31}, {37}};
static const int ffi_const_values[2] = {43, 0};
static volatile int ffi_volatile_values[2] = {47, 0};

static int ffi_read_target(ffi_target *value) {
    return value->value;
}
static int ffi_read_const(const int *values) {
    return values[0];
}
static int ffi_read_volatile(volatile int *values) {
    return values[0];
}
