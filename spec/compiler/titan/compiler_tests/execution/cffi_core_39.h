#include <lobject.h>
typedef struct TValue TValue;
typedef const int ffi_const_int;
typedef void (*ffi_void_callback)(void);
typedef ffi_const_int (*ffi_scalar_callback)(void);
typedef void (*ffi_value_callback)(TValue *);

static void ffi_direct_void(void) {}
static ffi_const_int ffi_direct_scalar(void) { return 42; }
static void ffi_touch_value(TValue *value) { (void)value; }

static ffi_void_callback ffi_void_pointer = ffi_direct_void;
static ffi_scalar_callback ffi_scalar_pointer =
    ffi_direct_scalar;
static ffi_value_callback ffi_value_pointer = ffi_touch_value;
