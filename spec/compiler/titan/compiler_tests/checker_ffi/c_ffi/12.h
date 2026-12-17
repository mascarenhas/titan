#include <lobject.h>
typedef int ffi_int;
extern int ffi_write_int(ffi_int *p);
extern int ffi_write_void(void *p);
extern int ffi_read_const_int(const ffi_int *p);
extern int ffi_read_const_void(const void *p);
