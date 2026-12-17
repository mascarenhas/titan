typedef int ffi_counter;
static int ffi_counter_read(ffi_counter *counter) {
    return *counter;
}
