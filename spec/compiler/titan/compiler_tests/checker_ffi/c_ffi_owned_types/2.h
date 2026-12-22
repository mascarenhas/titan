typedef struct ffi_item {
    int number;
} ffi_item;
static int ffi_read(const ffi_item *item) {
    return item->number;
}
