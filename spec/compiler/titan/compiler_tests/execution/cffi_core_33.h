#include <lobject.h>
typedef int ffi_int;
typedef struct TValue TValue;
static int ffi_write_int(ffi_int *p) { *p = 17; return 1; }
static int ffi_write_void(void *p) { *(ffi_int *)p = 23; return 1; }
static int ffi_write_value(void *p) {
    setivalue((TValue *)p, 77);
    return 1;
}
