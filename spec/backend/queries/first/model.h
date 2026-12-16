#ifndef TITAN_QUERY_MODEL_H
#define TITAN_QUERY_MODEL_H

#include <choice.h>

typedef unsigned long Count;
extern int compare_chars(const char *a, const signed char *b, const unsigned char *c);
struct Named { signed char byte; };
extern int Named(void);
struct Count { int ignored; };
typedef struct Node Node;
struct Node {
    const short code;
    unsigned kind : 3;
    signed delta : 5;
    Node *next;
    unsigned char payload[];
};
typedef union { int number; double real; } Choice;
typedef Count (*Callback)(const Node *, _Bool);
extern int dispatch(const Node *node, Count size, _Bool update, ...)
    __attribute__((warn_unused_result));

enum State { NEGATIVE = -5, POSITIVE = 9 };
#define COMPUTED ((unsigned int)(FROM_HEADER + FROM_ENV + FROM_PACK))
#define SCALE 1.25f
#define BUMP(x) ((x) + 1)
#endif
