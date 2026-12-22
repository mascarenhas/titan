#pragma once
#include <stdbool.h>
#include <string.h>
typedef struct sl_point { int x; int y; } sl_point;
typedef struct sl_rect { sl_point min; sl_point max; } sl_rect;
typedef union sl_number { int i; double d; } sl_number;
typedef struct sl_named {
    const char *name;
    const int id;
    bool on;
    unsigned mode : 3;
    int *link;
    int arr[4];
} sl_named;
typedef struct sl_const_pair { const sl_point first; const int count; } sl_const_pair;
typedef struct sl_text { const char *a; const char *b; } sl_text;
typedef struct sl_holder { sl_point p; int z; } sl_holder;
#define px p.x
typedef struct sl_self_branch { int sl_self_val; int extra; } sl_self_branch;
typedef struct sl_self_macro { sl_self_branch branch; int tail; } sl_self_macro;
static inline int sl_read_self_macro(sl_self_macro m) { return m.branch.sl_self_val; }
#define sl_self_val branch.sl_self_val

static int sl_log[8];
static int sl_log_count = 0;
static inline int sl_note(int value) {
    if (sl_log_count < 8) sl_log[sl_log_count++] = value;
    return value;
}
static inline int sl_logged(int index) { return sl_log[index]; }
static inline void sl_reset(void) { sl_log_count = 0; }
static inline int sl_sum(sl_point p) { return p.x * 10 + p.y; }
static inline int sl_sum_const(const sl_point *p) { return p->x * 10 + p->y; }
static inline int sl_area(sl_rect r) {
    return (r.max.x - r.min.x) * (r.max.y - r.min.y);
}
static inline int sl_named_check(sl_named n) {
    return (n.name ? (int)strlen(n.name) : -1) * 1000 + n.id * 100
        + (n.on ? 10 : 0) + (int)n.mode;
}
static inline int sl_const_pair_sum(sl_const_pair p) {
    return p.first.x + p.first.y + p.count;
}
static inline sl_const_pair sl_make_const_pair(int n) {
    sl_const_pair p = { { n, n }, n };
    return p;
}
static inline int sl_text_length(const sl_text *t) {
    return (int)(strlen(t->a) + strlen(t->b));
}
static inline int sl_first(const int *items) { return items[0]; }
static int sl_cell = 0;
static inline sl_named sl_make_named(void) {
    sl_named n = { "n", 1, true, 1, &sl_cell, { 5, 6, 7, 8 } };
    return n;
}
static inline int sl_write(int *target, int value) { *target = value; return value; }
