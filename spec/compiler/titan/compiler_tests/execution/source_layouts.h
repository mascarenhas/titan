#ifndef SOURCE_LAYOUTS_H
#define SOURCE_LAYOUTS_H

typedef struct sl_color { unsigned char r, g, b, a; } sl_color;
typedef struct sl_opaque sl_opaque;

static inline sl_color sl_make(int v) { sl_color c = { (unsigned char)v, 2, 3, 4 }; return c; }
static inline int sl_red(sl_color c) { return c.r; }
static inline sl_opaque *sl_none(void) { return 0; }

#endif
