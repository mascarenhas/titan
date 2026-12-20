#ifndef CHECKER_SOURCE_LAYOUTS_H
#define CHECKER_SOURCE_LAYOUTS_H

typedef struct sl_color { unsigned char r, g, b, a; } sl_color;
typedef struct sl_opaque sl_opaque;

sl_color sl_make(int v);
int sl_red(sl_color c);
sl_opaque *sl_none(void);

#endif
