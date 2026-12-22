static int ffi_first = 10;
static int ffi_second = 20;
static int ffi_third = 30;
static int *ffi_pointer_array[3] = {
    &ffi_first, &ffi_second, &ffi_third
};
static int ffi_row[3] = { 4, 5, 6 };
static int (*ffi_array_pointer)[3] = &ffi_row;
static int ffi_add_two(int value) {
    return value + 2;
}
static int (*ffi_callbacks[2])(int) = {
    ffi_add_two, ffi_add_two
};
static int (*ffi_row_factory(void))[3] {
    return &ffi_row;
}
static int ffi_matrix[1][3] = { { 7, 8, 9 } };
static int ffi_matrix_sum(int values[][3]) {
    return values[0][0] + values[0][1] + values[0][2];
}
