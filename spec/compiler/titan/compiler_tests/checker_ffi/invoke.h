#ifndef TITAN_CHECKER_INVOKE_H
#define TITAN_CHECKER_INVOKE_H

typedef int (*Adjust)(int);
static inline int invoke_now(Adjust action, int input) {
    return action(input);
}

struct Box { long value; };
struct Box round_trip(struct Box box);

typedef struct { int x; } Element;
typedef struct { const Element item; const Adjust callback; } View;
typedef const Element Frozen;
typedef const int ReadOnly;
typedef volatile int Watched;
int observe(const int *read_only, volatile int *watched);
void modify(int *value);

#endif
