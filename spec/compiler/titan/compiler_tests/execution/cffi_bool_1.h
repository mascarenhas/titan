#pragma once
#include <stdarg.h>
#include <stdbool.h>

typedef bool QB;
typedef struct fb_flags {
    bool on;
    QB q;
    unsigned mode : 3;
    bool bit : 1;
} fb_flags;
enum fb_mode { FB_OFF, FB_ON };

static int fb_ticks = 0;
static inline bool fb_is_pos(int x) { return x > 0; }
static inline QB fb_q_is_pos(int x) { return x > 0; }
static inline int fb_as_int(bool b) { return b ? 10 : 20; }
static inline void fb_set_out(bool *out, int x) { *out = x > 0; }
static inline bool fb_tick(int x) { fb_ticks++; return x > 0; }
static inline int fb_get_int(int x) { return x; }
static inline double fb_get_double(double x) { return x; }
static inline enum fb_mode fb_get_mode(int x) { return x ? FB_ON : FB_OFF; }
static inline int fb_sum(int n, ...) {
    va_list arguments;
    int total = 0;
    va_start(arguments, n);
    for (int i = 0; i < n; i++) total += va_arg(arguments, int);
    va_end(arguments);
    return total;
}
