#pragma once
typedef unsigned char av_byte;
typedef av_byte *av_bytes;
typedef struct av_info { unsigned short count; av_bytes bytes; } av_info;
static av_byte av_data[4];
static av_byte av_spare[4] = {7, 8, 9, 10};
static inline av_bytes av_first(void) {
  for (int i = 0; i < 4; i++) av_data[i] = (av_byte)(i + 1);
  return av_data;
}
static inline av_bytes av_second(void) { return av_spare; }
static inline av_bytes av_none(void) { return 0; }
static inline void *av_untyped(void) { return av_first(); }
static inline av_info av_startup(int present) { av_info info = { 4, present ? av_first() : 0 }; return info; }
typedef struct av_outer { int tag; av_info inner; } av_outer;
static inline void av_fill(av_outer *outer) { outer->inner.count = 4; outer->inner.bytes = av_first(); }
