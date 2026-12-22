#include <stdio.h>
extern FILE *const s;
FILE *const s = NULL;
#define s (s)
#define stream_alias (s)
#define stream_chain stream_alias
static int values[3] = { 7, 11, 13 };
#define values_alias (values)
static int add_one(int value) { return value + 1; }
#define function_alias (add_one)
static int (*const callback)(int) = add_one;
#define callback (callback)
#define callback_alias callback
