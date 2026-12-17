typedef void ffi_void;
typedef void *ffi_void_pointer;
typedef int ffi_int;
typedef char ffi_char;
typedef signed char ffi_signed_char;
typedef unsigned char ffi_unsigned_char;
typedef ffi_unsigned_char ffi_byte;

typedef struct ffi_item {
    int number;
} ffi_item;
typedef const ffi_item ffi_const_item;
typedef ffi_item *ffi_item_pointer;

typedef union ffi_cell {
    int integer_value;
    double number;
} ffi_cell;

typedef struct ffi_incomplete ffi_incomplete;
typedef int ffi_row[4];
typedef int ffi_callback(int);
typedef int (*ffi_callback_pointer)(int);

typedef struct ffi_flexible {
    int length;
    unsigned char bytes[];
} ffi_flexible;

typedef struct ffi_wide_flexible {
    int tag;
    int items[];
} ffi_wide_flexible;

static int ffi_read(const ffi_item *item) {
    return item->number;
}
static void ffi_write(ffi_item *item) {
    item->number = 41;
}
static int ffi_present(const void *pointer) {
    return pointer != 0;
}
static int ffi_pointer_present(ffi_item **pointer) {
    return pointer != 0;
}
