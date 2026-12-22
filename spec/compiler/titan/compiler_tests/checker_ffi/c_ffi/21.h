typedef double (*ffi_callback)(double);
extern int ffi_add1(int x);
extern double call_callback(ffi_callback cb, double x);
