#ifndef CHECKER_ARRAY_VIEWS_H
#define CHECKER_ARRAY_VIEWS_H
typedef unsigned char av_byte;
typedef av_byte *av_bytes;
typedef const av_byte *av_const_bytes;
typedef int av_four[4];
typedef struct av_info { unsigned short count; av_bytes bytes; } av_info;
av_info av_startup(void);
av_bytes av_fallback(void);
av_const_bytes av_readonly(void);
void *av_untyped(void);
#endif
