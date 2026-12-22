typedef struct ffi_projection_inner {
    int leaf;
} ffi_projection_inner;

typedef struct ffi_projection_left {
    ffi_projection_inner nested;
    double projected;
} ffi_projection_left;

typedef struct ffi_projection_right {
    ffi_projection_inner nested;
    double projected;
} ffi_projection_right;

typedef struct ffi_projection_bad {
    int projected;
} ffi_projection_bad;

static ffi_projection_left ffi_projection_left_value =
    { { 7 }, 701.0 };
static ffi_projection_right ffi_projection_right_value =
    { { 11 }, 1101.0 };
static ffi_projection_right *ffi_projection_right_ptr =
    &ffi_projection_right_value;
static ffi_projection_bad ffi_projection_bad_value = { 17 };

static int ffi_projection_physical_sum(void) {
    return (int)(ffi_projection_left_value.projected +
                 ffi_projection_right_value.projected);
}

#define projected nested.leaf
