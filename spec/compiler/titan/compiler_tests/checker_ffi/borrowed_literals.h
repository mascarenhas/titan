#ifndef CHECKER_BORROWED_LITERALS_H
#define CHECKER_BORROWED_LITERALS_H

typedef struct bl_text { const char *a; const char *b; } bl_text;
typedef struct bl_outer { bl_text inner; const char *c; } bl_outer;

int bl_text_sum(const bl_text *t);
int bl_text_value(bl_text t);
int bl_outer_sum(const bl_outer *o);
int bl_bytes(const char *s);

#endif
