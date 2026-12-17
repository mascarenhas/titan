typedef void ffi_void;
typedef struct ffi_item {
    int value;
} ffi_item;
typedef ffi_item *ffi_item_pointer;

static void ffi_write(ffi_item *item, int value) {
    item->value = value;
}
static int ffi_read(const ffi_item *item) {
    return item->value;
}
static void ffi_store_pointer(
    ffi_item **slot,
    ffi_item *item
) {
    *slot = item;
}
static int ffi_read_pointer(ffi_item **slot) {
    return (*slot)->value;
}
static int ffi_present(const void *pointer) {
    return pointer != 0;
}
