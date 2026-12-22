typedef const int ffi_const_int;
typedef volatile int ffi_volatile_int;
extern const int ffi_const_values[3];
extern volatile int ffi_volatile_values[3];
extern ffi_const_int ffi_typedef_const_values[3];
extern ffi_volatile_int ffi_typedef_volatile_values[3];
extern void ffi_take(int *values);
extern void ffi_take_const(const int *values);
extern void ffi_take_volatile(volatile int *values);
