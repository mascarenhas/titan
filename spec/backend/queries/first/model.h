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
typedef int (*OpenFunction)(Node *);
extern int open_hidden(Node *state) __attribute__((visibility("hidden"), nonnull(1)));
extern int open_ordinary(Node *state);
#define open_alias (open_hidden)
extern int dispatch(const Node *node, Count size, _Bool update, ...)
    __attribute__((warn_unused_result));

enum State { NEGATIVE = -5, POSITIVE = 9 };
typedef enum __attribute__((packed)) Flag { CLEAR = 0, SET = 255 } Flag;
enum High { WIDE = 0x100000000ULL };
enum Plain { ZERO = 0, ONE = 1 };
#define SET_ALIAS SET
#define COMPUTED ((unsigned int)(FROM_HEADER + FROM_ENV + FROM_PACK))
#define SCALE 1.25f
#define BUMP(x) ((x) + 1)

extern int shadowed;
#define shadowed (11 + FROM_ENV)
extern int mutable_value;
extern const int readonly_value;
extern int *current_cache(void);
#define CACHE (*current_cache())
#define READONLY_ALIAS (readonly_value)
#define CALCULATED (*current_cache() + 2)
typedef struct __attribute__((packed)) {
    char lead;
    union {
        struct { unsigned short x; unsigned int tag; };
        long long bits;
    };
} Promoted;

struct HiddenPointee { int omitted; };
typedef struct {
    struct {
        struct { unsigned short value; } leaf;
    } children[3];
    struct HiddenPointee *pointer_only;
    Choice first, second;
} Nested;

typedef struct __attribute__((packed)) {
    int mtime;
    const struct {
        union {
            struct { unsigned char code; int sec; };
            unsigned word;
        };
    } stamp;
} Dates;
#define mtime stamp.sec
#define bits_view stamp.word
#define ignored_alias stamp.missing
#define gone_alias stamp.code
#undef gone_alias
struct Inner { const int arr[4]; };
struct Outer { struct Inner stamp; };
#define my_const_arr stamp.arr
#endif
