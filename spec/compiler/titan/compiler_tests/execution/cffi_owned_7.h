#include "titan/ffi.h"

typedef void *ffi_void_pointer;
static void *ffi_saved_record;

static int ffi_remember_record(
    void *record,
    int marker
) {
    ffi_saved_record = record;
    return marker;
}

static Udata *ffi_saved_record_udata(void) {
    return (Udata *)ffi_saved_record;
}
