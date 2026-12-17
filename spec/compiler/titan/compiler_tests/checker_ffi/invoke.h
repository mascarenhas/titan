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
typedef struct InlineBox { Element inner; int data[2]; int *pointer; } InlineBox;
extern const InlineBox frozen_box;
void update_box(InlineBox *box);
void inspect_box(const InlineBox *box);
void inspect_int(const int *a);
typedef volatile int Watched;
int observe(const int *read_only, volatile int *watched);
void modify(int *value);
char echo_char(char value);
void take_bytes(const char *plain, const signed char *signed_bytes,
                const unsigned char *unsigned_bytes);
typedef int (*ReadChar)(const char *bytes);
int read_char(ReadChar action);

typedef struct {
    int before;
    union {
        struct { int left, right; };
        float alternative;
    };
    unsigned char bytes[4];
} Choice;
Choice make_choice(void);
void consume_bytes(const unsigned char *src);
static int mutable_cell;
#define CURRENT_CELL (mutable_cell)
static Choice current_choice;
#define CURRENT_CHOICE (current_choice)
#define MASK ((unsigned int)0x80000000)
#define FIELD_LIMIT 7u
#define TOO_LARGE 8u
typedef struct {
    unsigned int low : 3;
    unsigned int high : 4;
} Bits;
typedef struct {
    int original;
    struct {
        union {
            struct { int sec, fraction; };
            unsigned word;
        };
    } stamp;
} Dated;
#define original stamp.sec
#define secs stamp.sec
#define fraction_view stamp.fraction
#define scalar_view stamp.word
typedef enum __attribute__((packed)) Flag { LOW_FLAG = 0, HIGH_FLAG = 255 } Flag;
#define FLAG_ALIAS HIGH_FLAG
typedef struct { int x; const int absent; } Partial;

#endif
