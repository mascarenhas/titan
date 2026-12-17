typedef void *ffi_void_pointer;
static int ffi_present_record(void *record, int marker) {
    return record != 0 ? marker : 0;
}
