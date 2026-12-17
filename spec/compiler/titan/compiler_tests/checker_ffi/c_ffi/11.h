typedef int type;
typedef struct ffi_keyword_holder {
    int when;
    int interface;
} ffi_keyword_holder;

static int repeat = 3;
static int interface = 4;
static int when(int repeat, type interface) {
    return repeat + interface;
}
