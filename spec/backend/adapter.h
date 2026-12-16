#ifndef TITAN_TEST_ADAPTER_H
#define TITAN_TEST_ADAPTER_H

typedef signed char Small;
typedef float Real;
typedef struct { double d; int x; } Pair;
typedef struct __attribute__((packed)) { unsigned char tag; const int count; } Packed;
typedef struct { Pair p; long long words[4]; } Large;
typedef Pair (*Transform)(Pair, Small, _Bool);

Pair combine(Pair p, Small n, _Bool plus);
Packed change(Packed p, int *a, int *b);
Large rotate(Large value);
int promoted(int marker, ...);
void write_then_jump(int *a, int *b);
Pair callback(Pair p, Small n, _Bool plus);
Packed packed_callback(Packed value, int *address);
Small invert(Small x);
void notify(int *address);

static inline Transform callback_address(void) { return callback; }

static inline int take_str(const char *s) { return s[0] + 2 * s[1]; }

static inline int next_count(void) {
    static int count;
    return ++count;
}

#define ALIAS_COUNT (next_count)
static inline int *cell_at(void) {
    static int cell = 5;
    ++cell;
    return &cell;
}
#define TEST_CELL (*cell_at())
#define TEST_VALUE (TEST_CELL + 17)

#endif
