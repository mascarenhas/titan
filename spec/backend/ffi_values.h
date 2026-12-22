#ifndef TITAN_FFI_VALUES_H
#define TITAN_FFI_VALUES_H
#include "adapter.h"
#include <titan/scope.h>
typedef int (*Scoped)(titan_scope_token, int);
static titan_scope_token expired;
static inline int invoke_scoped(Scoped fn, titan_scope_token token, int n) {
    expired = token;
    return fn(token, n);
}
static inline int try_expired(Scoped fn) { return fn(expired, 6); }
static inline int pointed(const int *n) { return *n; }
static inline int *selected(void) {
    static int cell = 10;
    ++cell;
    return &cell;
}
#define SELECTED (*selected())
#define CALCULATED (SELECTED + 9)

typedef unsigned char Byte;
typedef int (*Identity)(int);
typedef int (*ReadChar)(const char *);
typedef Packed (*Repack)(Packed);
typedef struct { unsigned code:3; signed bias:5; unsigned char tag; } Bits;
typedef struct { int elements[4]; int value; } Sample;
#define SAMPLE_MACRO ((Sample){ .elements = { 4, 5, 6, 7 }, .value = 11 })
typedef struct { int n; double data[]; } Batch;
typedef int Fixed[3];
static inline int from_views(const unsigned char *a, const char *b, int *item) {
    return a[0] + b[1] + ++item[0];
}
static inline int invoke_now(Identity fn, int n) { return fn(n); }
static inline int read_now(ReadChar fn) { return fn("abc"); }
static inline Packed invoke_packed(Repack fn, Packed p) { return fn(p); }
static inline int pair_snapshot(Pair a, Pair b) { return a.x * 10 + b.x; }
static inline int bits_snapshot(Bits x) { return x.code * 10 + x.bias + x.tag; }
static inline unsigned long long large_unsigned(void) { return ~0ULL; }
static inline long double precise(void) { return 1.0L + 0x1p-62L; }
static inline int next_signed(char byte) { return (int)byte + 1; }
static inline int same_address(int *a, int *b) { *a = 9; *b += 7; return a == b; }
static inline Identity no_callback(void) { return (Identity)0; }
static inline void set_sample(Sample *s) { s->value = 37; }
static inline void set_int(int *p) { *p = 37; }
typedef struct { int tag; int items[]; } FlexPacket;
typedef Sample *SharedSamplePtr;
typedef Sample SharedSampleArr[];
static const enum { ANON_ENUM_VAL = 77 } anon_enum_object = ANON_ENUM_VAL;
static struct { int number; } anon_struct_object = { 88 };
static inline int c_bool_as_int(_Bool b) { return b ? 10 : 20; }
typedef unsigned __int128 FfiU128;
typedef __int128 FfiI128;
static inline FfiU128 u128_make(long long hi, long long lo) {
    return ((FfiU128)(unsigned long long)hi << 64) | (FfiU128)(unsigned long long)lo;
}
static inline FfiI128 i128_make(long long hi, long long lo) {
    return (FfiI128)(((FfiU128)(unsigned long long)hi << 64) | (FfiU128)(unsigned long long)lo);
}
typedef struct { const int left; const int right; } ConstPair;
static inline ConstPair const_pair_make(int a, int b) { ConstPair p = { a, b }; return p; }
static inline int const_pair_score(ConstPair p) { return p.left * 10 + p.right; }
#endif
