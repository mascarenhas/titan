#include <errno.h>
static void ffi_set_errno(int requested) { errno = requested; }
