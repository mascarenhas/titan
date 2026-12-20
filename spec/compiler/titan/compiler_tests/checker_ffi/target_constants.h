#ifndef CHECKER_TARGET_CONSTANTS_H
#define CHECKER_TARGET_CONSTANTS_H

#include <stdint.h>

#if defined(__wasm__)
#define FD_TARGET 1
#else
#define FD_TARGET 300
#endif

#endif
