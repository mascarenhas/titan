typedef unsigned char ffi_uchar;
typedef unsigned int ffi_uint;
typedef unsigned long ffi_ulong;
typedef float ffi_float;

#define FFI_UINT_MAX 0xffffffffU

static int ffi_neg_seven(void) { return -7; }
static int ffi_three(void) { return 3; }
static ffi_uint ffi_uint_max(void) { return FFI_UINT_MAX; }
static ffi_uint ffi_uint_one(void) { return 1U; }
static ffi_uint ffi_uint_zero(void) { return 0U; }
static ffi_uchar ffi_uchar_max(void) { return 255U; }
static ffi_uchar ffi_uchar_one(void) { return 1U; }
static ffi_ulong ffi_ulong_three(void) { return 3UL; }
static ffi_float ffi_float_one(void) { return 1.0f; }
static ffi_uint ffi_bits_a(void) { return 0xf0U; }
static ffi_uint ffi_bits_b(void) { return 0xaaU; }
static ffi_uint ffi_bits_low(void) { return 0x0fU; }

static int ffi_values[4] = { 11, 22, 33, 44 };
static int ffi_read_int(const int *value) { return *value; }
static int *ffi_begin(void) { return ffi_values; }
static int *ffi_end(void) { return ffi_values + 4; }
static int *ffi_null(void) { return (int *)0; }

typedef struct ffi_item { int value; } ffi_item;
typedef struct ffi_other { int value; } ffi_other;
static union {
    ffi_item item;
    ffi_other other;
} ffi_shared;
static ffi_item *ffi_as_item(void) { return &ffi_shared.item; }
static ffi_other *ffi_as_other(void) { return &ffi_shared.other; }

typedef int (*ffi_callback)(int value);
static int ffi_callback_impl(int value) { return value + 1; }
static ffi_callback ffi_callback_a(void) {
    return ffi_callback_impl;
}
static ffi_callback ffi_callback_b(void) {
    return ffi_callback_impl;
}

static int ffi_evaluation_log;
static void ffi_reset_log(void) { ffi_evaluation_log = 0; }
static int ffi_left(void) {
    ffi_evaluation_log = ffi_evaluation_log * 10 + 1;
    return 1;
}
static int ffi_right(void) {
    ffi_evaluation_log = ffi_evaluation_log * 10 + 2;
    return 2;
}
static int ffi_get_log(void) { return ffi_evaluation_log; }
