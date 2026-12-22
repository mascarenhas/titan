#include <stdarg.h>
typedef char ffi_char;

static int ffi_vararg_string_length(int marker, ...) {
    const char *value;
    int length = 0;
    va_list args;
    (void)marker;
    va_start(args, marker);
    value = va_arg(args, const char *);
    va_end(args);
    while (value[length] != '\0') length++;
    return length;
}
