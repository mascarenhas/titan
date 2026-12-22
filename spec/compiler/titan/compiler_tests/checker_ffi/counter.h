#ifndef TITAN_CHECKER_COUNTER_H
#define TITAN_CHECKER_COUNTER_H
static inline int next_val(void) {
    static int n = 0;
    return ++n;
}
#endif
