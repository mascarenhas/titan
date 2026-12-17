typedef struct ffi_item {
    int value;
} ffi_item;

static void ffi_write(ffi_item *item, int value) {
    item->value = value;
}
static int ffi_read(const ffi_item *item) {
    return item->value;
}
