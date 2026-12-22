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

static ffi_projection_left ffi_projection_left_value =
    { { 7 }, 701.0 };
static ffi_projection_right ffi_projection_right_value =
    { { 11 }, 1101.0 };
static ffi_projection_right *ffi_projection_right_ptr =
    &ffi_projection_right_value;

static int ffi_projection_physical_sum(void) {
    return (int)(ffi_projection_left_value.projected +
                 ffi_projection_right_value.projected);
}

#define projected nested.leaf
