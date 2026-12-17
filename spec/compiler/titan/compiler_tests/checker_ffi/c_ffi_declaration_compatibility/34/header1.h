typedef void (*ffi_mutable_callback)(int *);
typedef void (*ffi_const_callback)(const int *);
extern ffi_mutable_callback ffi_get_callback(void);
extern void ffi_take_callback(ffi_const_callback callback);
