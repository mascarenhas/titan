typedef int ffi_int;
typedef struct ffi_box {
    int field;
    int *pointer;
} ffi_box;
extern ffi_box ffi_make_box(void);
extern void ffi_observe_box(const ffi_box *box);
extern void ffi_mutate_box(ffi_box *box);
extern void ffi_observe_ints(const int *items);
extern void ffi_mutate_ints(int *items);
