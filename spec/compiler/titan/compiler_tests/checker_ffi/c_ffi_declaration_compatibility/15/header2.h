typedef int ffi_known_array[7];
typedef ffi_known_array *ffi_known_pointer;
extern ffi_known_array *ffi_pointer;
extern int ffi_function(ffi_known_pointer value);
