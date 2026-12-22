#ifndef TITAN_TEST_DA_FFI_RUNTIME_H
#define TITAN_TEST_DA_FFI_RUNTIME_H

typedef struct da_pair { int x; int y; } da_pair;
static da_pair da_make(int x, int y) { da_pair p = { x, y }; return p; }
static void da_bump(da_pair *p) { p->x += 10; }

typedef struct da_p2c { const int *p; int v; } da_p2c;
typedef struct da_bf { int : 4; int v; } da_bf;
static const int da_val = 7;
static da_p2c da_make_p2c(void) { da_p2c s = { &da_val, 35 }; return s; }
static da_bf da_make_bf(void) { da_bf s = { 12 }; return s; }

#endif
