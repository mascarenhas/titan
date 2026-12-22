#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#define FD_SMALL 7
#define FD_EIGHT 8
#define FD_FOUR 4
#define FD_THREE 3
#define FD_BIG 3553
#define FD_NEG (-1)
#define FD_NEG4 (-4)
#define FD_NEG5 (-5)
#define FD_HIGH 0x80000000
#define FD_TWO_U 2u
#define FD_ZERO 0
#define FD_ONE 1
#define FD_TWO 2
#define FD_256 256
#define FD_U64MAX UINT64_MAX
#define FD_SIZE sizeof(int)
#define FD_FLAG_A 1
#define FD_FLAG_B 4u
typedef unsigned int fd_u32;
typedef int fd_int;
typedef unsigned short fd_u16;
typedef enum fd_color { FD_RED, FD_GREEN, FD_BLUE } fd_color;
typedef enum fd_other { FD_X = 1, FD_Y = 200 } fd_other;
typedef enum __attribute__((packed)) fd_small { FD_S0, FD_S1 } fd_small;
typedef struct fd_bits {
    unsigned u3 : 3;
    int i3 : 3;
    signed int s3 : 3;
    bool b : 1;
    unsigned u_div3 : 6 / 2;
    unsigned u_div2 : 5 / 2;
    unsigned u_sym : sizeof(char);
    unsigned u_enum : FD_BLUE;
    int i_sym : sizeof(char);
    int whole;
} fd_bits;
extern void fd_take_short(short s);
extern void fd_take_u32(fd_u32 value);
extern void fd_take_color(fd_color c);
extern void fd_take_small(fd_small c);
extern short fd_make_short(int n);
