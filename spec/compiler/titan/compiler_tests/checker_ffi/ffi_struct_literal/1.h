#include <stdbool.h>
typedef struct sl_point { int x; int y; } sl_point;
typedef struct sl_rect { sl_point min; sl_point max; } sl_rect;
typedef union sl_number { int i; double d; } sl_number;
typedef struct sl_tagged {
    int kind;
    union { int i; double d; } as;
    sl_number number;
} sl_tagged;
typedef struct sl_named {
    const char *name;
    const int id;
    bool on;
    unsigned mode : 3;
    int *link;
    int arr[4];
} sl_named;
typedef struct sl_flex { int n; int items[]; } sl_flex;
struct sl_opaque;
typedef struct sl_opaque sl_opaque;
typedef struct sl_wrap { struct { int inner; } nested; int other; } sl_wrap;
typedef struct sl_holder { sl_point p; int z; } sl_holder;
#define px p.x
#define px_again p.x
#define deep min.x
typedef struct sl_anon_outer {
    int tag;
    union {
        int first;
        int second;
        struct { int a; int b; };
    };
    union {
        int u2_x;
        int u2_y;
    };
} sl_anon_outer;
typedef union sl_union_anon_struct {
    struct { int sa; int sb; };
    double d;
} sl_union_anon_struct;

extern int sl_by_value(sl_point p);
extern int sl_by_const(const sl_point *p);
extern int sl_by_mutable(sl_point *p);
extern int sl_mutable_ints(int *p);
extern int sl_const_ints(const int *p);
extern sl_named sl_make_named(void);
extern sl_point sl_make_point(void);
