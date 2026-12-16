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
typedef int Four[4];
void inspect_int(const int *a);
typedef volatile int Watched;
int observe(const int *read_only, volatile int *watched);
void modify(int *value);
char echo_char(char value);
void take_bytes(const char *plain, const signed char *signed_bytes,
                const unsigned char *unsigned_bytes);
typedef int (*ReadChar)(const char *bytes);
int read_char(ReadChar action);

#endif
