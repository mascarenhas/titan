#include <stdbool.h>
extern void dc_take(bool *flags);
extern void dc_take_int(int *value);
extern int dc_count(const char *text);
typedef struct dc_point { int x; } dc_point;
typedef struct dc_box { int *value; } dc_box;
