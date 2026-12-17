#include <stddef.h>
#include <stdio.h>

typedef const char *sp_cstr;
typedef char *sp_mstr;
typedef const unsigned char sp_cbyte;

struct sp_holder {
    const char *name;
    char *buffer;
    const void *view;
    void *data;
};

extern size_t sp_const_char(const char *s);
extern size_t sp_const_void(const void *s);
extern size_t sp_const_uchar(const unsigned char *s);
extern size_t sp_const_schar(const signed char *s);
extern size_t sp_typedef_const(sp_cstr s);
extern size_t sp_typedef_pointee(const sp_cbyte *s);
extern size_t sp_char_const(char const *s);
extern size_t sp_mutable_char(char *s);
extern size_t sp_mutable_void(void *s);
extern size_t sp_mutable_uchar(unsigned char *s);
extern size_t sp_typedef_mutable(sp_mstr s);
extern void sp_fill(char *buffer, size_t size);
extern int sp_vprint(const char *format, ...);
