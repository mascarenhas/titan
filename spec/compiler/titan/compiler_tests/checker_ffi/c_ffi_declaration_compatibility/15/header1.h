typedef int ffi_unknown_array[];
typedef ffi_unknown_array *ffi_unknown_pointer;
extern ffi_unknown_array *ffi_pointer;
extern ffi_unknown_array *ffi_untouched;
extern int ffi_function(ffi_unknown_pointer value);
extern int ffi_function_untouched(ffi_unknown_pointer value);
