#pragma once
#include <stdbool.h>
#include <stdint.h>
#define FD_SMALL 7
#define FD_BIG 3553
#define FD_NEG (-1)
#define FD_HIGH 0x80000000
#define FD_ONE 1
#define FD_U64MAX UINT64_MAX
#define FD_FLAG_A 1
#define FD_FLAG_B 4u
#if defined(__wasm__)
#define FD_TARGET 1
#else
#define FD_TARGET 300
#endif
typedef unsigned int fd_u32;
typedef enum fd_color { FD_RED, FD_GREEN, FD_BLUE } fd_color;
typedef enum fd_other { FD_X = 1, FD_Y = 200 } fd_other;
typedef struct fd_bits { unsigned u3 : 3; int i3 : 3; bool b : 1; } fd_bits;
static inline int fd_short_value(short s) { return s; }
static inline unsigned long long fd_u64_value(uint64_t v) { return v == UINT64_MAX ? 1 : 0; }
static inline int fd_color_value(fd_color c) { return (int)c; }
static inline int fd_bits_value(fd_bits b) { return (int)b.u3 * 100 + b.i3 * 10 + b.b; }
