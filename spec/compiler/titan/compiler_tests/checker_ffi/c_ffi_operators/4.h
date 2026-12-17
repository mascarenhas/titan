typedef unsigned char ffi_uchar;
typedef unsigned int ffi_uint;
typedef unsigned long ffi_ulong;
typedef float ffi_float;
typedef double ffi_double;
typedef void ffi_void;

typedef struct ffi_item { int value; } ffi_item;
typedef struct ffi_other { int value; } ffi_other;
typedef struct ffi_bits {
    unsigned int bits : 3;
} ffi_bits;
typedef struct ffi_opaque ffi_opaque;
typedef int (*ffi_callback)(int value);
typedef volatile ffi_other *ffi_volatile_other_pointer;

extern int ffi_array[4];
extern ffi_bits ffi_flags;
