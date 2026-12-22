typedef unsigned int ffi_uint;
typedef unsigned char ffi_uchar;

static int ffi_neg(void) { return -7; }
static int ffi_three(void) { return 3; }
static ffi_uint ffi_bits(void) { return 0xf0U; }
static ffi_uint ffi_mask(void) { return 0xaaU; }
static ffi_uchar ffi_one(void) { return 1U; }
static ffi_uint ffi_max(void) { return 0xffffffffU; }

static int ffi_values[3] = { 11, 22, 33 };
static int *ffi_begin(void) { return ffi_values; }
static int *ffi_end(void) { return ffi_values + 3; }
static int *ffi_null(void) { return (int *)0; }

typedef struct ffi_left { int value; } ffi_left;
typedef struct ffi_right { int value; } ffi_right;
static union {
    ffi_left left;
    ffi_right right;
} ffi_shared;
static ffi_left *ffi_left_pointer(void) {
    return &ffi_shared.left;
}
static ffi_right *ffi_right_pointer(void) {
    return &ffi_shared.right;
}

typedef int (*ffi_callback)(int);
static int ffi_increment(int value) { return value + 1; }
static ffi_callback ffi_get_callback(void) {
    return ffi_increment;
}

static int ffi_log;
static void ffi_reset_log(void) { ffi_log = 0; }
static int ffi_first(void) {
    ffi_log = ffi_log * 10 + 1;
    return 1;
}
static int ffi_second(void) {
    ffi_log = ffi_log * 10 + 2;
    return 2;
}
static int ffi_get_log(void) { return ffi_log; }
