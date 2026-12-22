#ifndef TITAN_TEST_FFI_BASIC_RUNTIME_H
#define TITAN_TEST_FFI_BASIC_RUNTIME_H

#include "lobject.h"

typedef void *fixture_void_pointer;
typedef int *fixture_int_pointer;
typedef int fixture_scalar;
typedef long fixture_chain_base;
typedef fixture_chain_base fixture_chain_one;
typedef fixture_chain_one fixture_chain_two;
typedef struct fixture_object { int marker; } fixture_object;

#define FIXTURE_CONSTANT 41

static int fixture_box = 0;
static fixture_scalar fixture_global = 11;
static fixture_object fixture_present_object = { 1 };

static inline TValue fixture_value_echo(TValue value) { return value; }
static inline int fixture_value_seen(TValue value) {
    return !ttisnil(&value);
}
static inline void fixture_value_store(TValue *out, TValue value) {
    *out = value;
}
static inline fixture_void_pointer fixture_box_void(void) {
    return &fixture_box;
}
static inline void fixture_write_int(fixture_int_pointer p, int value) {
    *p = value;
}
static inline int fixture_read_int(fixture_int_pointer p) { return *p; }
static inline int fixture_first_byte(fixture_void_pointer p) {
    return *(const unsigned char *)p;
}
static inline fixture_scalar fixture_scalar_value(void) { return 4; }
static inline fixture_chain_two fixture_chain_value(void) { return 23; }
static inline void fixture_set_global(fixture_scalar value) {
    fixture_global = value;
}
static inline fixture_object *fixture_pointer(fixture_scalar present) {
    return present ? &fixture_present_object : 0;
}

#endif
