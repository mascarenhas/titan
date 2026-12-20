#ifndef TITAN_TEST_FOREIGN_CONST_RET_FFI_H
#define TITAN_TEST_FOREIGN_CONST_RET_FFI_H
typedef struct fcr_cpair { const int a; int b; } fcr_cpair;
static inline fcr_cpair fcr_cpair_make(int a, int b) { fcr_cpair p = { a, b }; return p; }
static inline int fcr_cpair_value(fcr_cpair p) { return p.a * 10 + p.b; }
#endif
