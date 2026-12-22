#include <stdint.h>

typedef struct { uint8_t tag; int32_t value; } Cell;
typedef int32_t (*Adjust)(signed char n, _Bool flag);
extern int32_t update_1(Cell *, Adjust, signed char n, _Bool flag);

static unsigned calls;
static int32_t adjust(signed char n, _Bool flag) {
    calls++;
    return flag ? 3 * n : 0;
}

int check(void) {
    Cell cell = { 27, 31 };
    if (update_1(&cell, adjust, -3, 1) != 22 || cell.value != 22 || calls != 1) return 1;
    if (update_1(&cell, adjust, -7, 0) != 29 || cell.value != 29 || calls != 1) return 2;
    return cell.tag == 27 ? 0 : 3;
}

#ifndef __wasm__
int main(void) { return check(); }
#endif
