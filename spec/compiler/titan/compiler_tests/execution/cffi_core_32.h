#include <lobject.h>
typedef int ffi_int;
typedef struct TValue TValue;
static int ffi_read_const_int(const int *p) { return *p + 1; }
static ffi_int ffi_make_int(void) { return 18; }
static int ffi_has_const_ptr(const void *p) { return p != 0; }
static int ffi_has_const_tvalue(const TValue *p) { return p != 0; }
