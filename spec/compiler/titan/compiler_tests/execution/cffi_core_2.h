#include <string.h>
static int ffi_literal_order(int first, const char *middle, int last) {
    return strcmp(middle, "middle") == 0 ? first * 10 + last : -1;
}
