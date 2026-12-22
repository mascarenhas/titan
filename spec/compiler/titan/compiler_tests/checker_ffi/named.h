typedef struct ffi_node ffi_node;
typedef int (*ffi_callback)(int value);
typedef int ffi_int;
typedef long ffi_intptr;

extern int ffi_reordered(int left, int right);
extern int ffi_keyword(int repeat);
extern int ffi_when(int when);
extern int ffi_zero(void);
extern int ffi_nullable(struct ffi_node *pointer, int required);
extern int ffi_named(int left, int right);
extern int ffi_variadic(int fixed, ...);
extern int ffi_strict(int first, int second);
