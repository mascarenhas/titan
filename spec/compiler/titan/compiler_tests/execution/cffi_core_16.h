typedef int ffi_int;
typedef struct ffi_point { int x; } ffi_point;
typedef struct ffi_inner { int x; } ffi_inner;
typedef struct ffi_owner {
    ffi_inner inner;
    int values[2];
} ffi_owner;
typedef struct ffi_link {
    ffi_point *next;
} ffi_link;
typedef struct ffi_outer {
    ffi_point *ptr_field;
} ffi_outer;
typedef struct ffi_pointer_array {
    ffi_point *items[2];
} ffi_pointer_array;
static int ffi_values[2] = { 10, 20 };
static ffi_point ffi_point_value = { 30 };
static ffi_point *ffi_point_ptr = &ffi_point_value;
static ffi_point *ffi_null_point = 0;
static ffi_link *ffi_null_link_ptr = 0;
static int ffi_by_value_trace = 0;
static void ffi_reset_by_value_trace(void) {
    ffi_by_value_trace = 0;
}
static ffi_outer ffi_make_outer(void) {
    ffi_by_value_trace = ffi_by_value_trace * 10 + 1;
    ffi_outer result = { &ffi_point_value };
    return result;
}
static int ffi_outer_rhs(void) {
    ffi_by_value_trace = ffi_by_value_trace * 10 + 2;
    return 818;
}
static ffi_pointer_array ffi_make_pointer_array(void) {
    ffi_by_value_trace = ffi_by_value_trace * 10 + 1;
    ffi_pointer_array result = {
        { &ffi_point_value, &ffi_point_value }
    };
    return result;
}
static int ffi_pointer_array_index(void) {
    ffi_by_value_trace = ffi_by_value_trace * 10 + 2;
    return 0;
}
static int ffi_pointer_array_rhs(void) {
    ffi_by_value_trace = ffi_by_value_trace * 10 + 3;
    return 828;
}
