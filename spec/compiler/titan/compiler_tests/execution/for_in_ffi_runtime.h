#ifndef TITAN_EXEC_FOR_IN_FFI_RUNTIME_H
#define TITAN_EXEC_FOR_IN_FFI_RUNTIME_H

typedef int for_in_ffi_int;
typedef for_in_ffi_int *for_in_ffi_int_ptr;

static int for_in_ffi_values[3] = { 2, 4, 8 };
static int for_in_ffi_index = 0;
static int for_in_ffi_closed = 0;

static for_in_ffi_int_ptr for_in_ffi_next(void) {
    if (for_in_ffi_index >= 3) return 0;
    return &for_in_ffi_values[for_in_ffi_index++];
}

static void for_in_ffi_close(void) {
    for_in_ffi_closed += 10;
}

static for_in_ffi_int_ptr (*for_in_ffi_next_pointer)(void) = for_in_ffi_next;
static void (*for_in_ffi_close_pointer)(void) = for_in_ffi_close;

static void for_in_ffi_reset(void) {
    for_in_ffi_index = 0;
    for_in_ffi_closed = 0;
}

#endif
