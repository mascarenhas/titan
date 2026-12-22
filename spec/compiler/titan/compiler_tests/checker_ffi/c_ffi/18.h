typedef int (*ffi_callback)(int);
extern int ffi_add1(int x);
extern int call_callback(ffi_callback cb, int x);
