#ifndef TITAN_EXEC_CLOSURES_FFI_RUNTIME_H
#define TITAN_EXEC_CLOSURES_FFI_RUNTIME_H

typedef int ffi_closure_file;
typedef unsigned long ffi_closure_size;

static inline ffi_closure_file *ffi_closure_open(int present) {
    static ffi_closure_file sentinel = 1;
    return present ? &sentinel : (ffi_closure_file *)0;
}

static inline ffi_closure_size ffi_closure_next_number(int step) {
    static const ffi_closure_size seq[5] = { 4, 2, 2, 0, 0 };
    return (step >= 0 && step < 5) ? seq[step] : 0;
}

#endif
