typedef void ffi_void;
typedef int ffi_int;
typedef unsigned int ffi_uint;
typedef double ffi_double;
typedef char ffi_char;

typedef struct ffi_item {
    int value;
} ffi_item;
typedef struct ffi_incomplete ffi_incomplete;
typedef int ffi_row[3];
typedef int (*ffi_callback)(int);

static int ffi_add(int lhs, int rhs) {
    return lhs + rhs;
}
static int ffi_text_present(const char *text) {
    return text != 0;
}
        void ffi_outputs(ffi_item **item, const char **text);
        void ffi_mutable_text(char **text);
