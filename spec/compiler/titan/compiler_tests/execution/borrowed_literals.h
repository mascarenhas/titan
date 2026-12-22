#pragma once
typedef struct bl_text { const char *a; const char *b; } bl_text;
typedef struct bl_outer { bl_text inner; const char *c; } bl_outer;
static inline int bl_bytes(const char *s) { int n = 0; while (*s) n += (unsigned char)*s++; return n; }
static inline int bl_text_sum(const bl_text *t) { return bl_bytes(t->a) + bl_bytes(t->b); }
static inline int bl_text_value(bl_text t) { return bl_bytes(t.a) + bl_bytes(t.b); }
static inline int bl_outer_sum(const bl_outer *o) { return bl_text_sum(&o->inner) + bl_bytes(o->c); }
