#ifndef TITAN_BROWSER_THREAD_CUSTOM_IMP_H
#define TITAN_BROWSER_THREAD_CUSTOM_IMP_H

#include <stdint.h>
#include "titan/ffi.h"

TITAN_WASM_IMPORT("custom_thread_add")
int32_t custom_thread_add(int32_t a, int32_t b);

#endif
