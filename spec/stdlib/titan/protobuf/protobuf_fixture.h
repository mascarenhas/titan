#ifndef TITAN_SPEC_PROTOBUF_FIXTURE_H
#define TITAN_SPEC_PROTOBUF_FIXTURE_H

/* Use the authoritative raw-buffer collaboration contract, not a layout mirror. */
#include "../../../../titan/protobuf/native.h"
typedef int titan_protobuf_row[1 + 2];
typedef int32_t titan_protobuf_i32_4[4];
typedef uint16_t titan_protobuf_u16_3[3];
typedef float titan_protobuf_f32_3[3];
typedef double titan_protobuf_f64_2[2];
typedef char titan_protobuf_char_4[4];
typedef _Bool titan_protobuf_bool_3[3];

typedef struct titan_protobuf_pair {
  int x;
  unsigned long long serial;
  float ratio;
} titan_protobuf_pair;

typedef struct titan_protobuf_packet {
  titan_protobuf_pair pair;
  titan_protobuf_row row;
  void *pointer;
  unsigned int mode : 3;
  signed int offset : 5;
} titan_protobuf_packet;

typedef struct titan_protobuf_grow_mut_ctx {
  lua_State *L;
  int64_t *owned_data;
  size_t owned_count;
  int array_stack_idx;
  int callback_stack_idx;
  int mode;
  int fired;
} titan_protobuf_grow_mut_ctx;

typedef struct titan_protobuf_decorated_buf {
  titan_protobuf_buffer buf;
  titan_protobuf_grow_mut_ctx *ctx;
} titan_protobuf_decorated_buf;

static inline long double titan_protobuf_long_double(void) {
  return 0x1.000000000000001p0L;
}

static inline int titan_protobuf_increment(int value) {
  return value + 1;
}

/* Synthetic addresses are compared and serialized, never dereferenced. */
static inline void *titan_protobuf_pointer_pattern(int64_t value) {
  uint64_t bits;
  memcpy(&bits, &value, sizeof(bits));
  return (void *)(uintptr_t)bits;
}

#endif
