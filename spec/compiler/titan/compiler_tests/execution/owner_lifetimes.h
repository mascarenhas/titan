#ifndef OWNER_LIFETIMES_H
#define OWNER_LIFETIMES_H

typedef struct ol_flex { int count; int items[]; } ol_flex;

static void ol_init(ol_flex *flex, int tag) { flex->count = 4; flex->items[0] = tag; }
static int ol_read(const int *items, int live) { return items[0] * 10 + live; }

#endif
