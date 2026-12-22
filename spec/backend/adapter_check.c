/* Compiled separately by the destination C compiler. Only adapter.h is
 * visible to the Clang bridge; these prototypes check the pointer contract. */
#include "adapter.h"
#include <setjmp.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

void call_pair(Pair *, const Pair *, const Small *, const _Bool *);
void call_indirect(Transform, Pair *, const Pair *, const Small *, const _Bool *);
void call_packed(Packed *, const Packed *, int *const *, int *const *);
void call_large(Large *, const Large *);
void call_variadic(int *, const int *, const Small *, const Real *, const Packed *);
void call_legacy(int *, const Small *, const Real *);
int legacy(int small, double real) { return small == -11 && real == 2.5; }
void call_jump(int *const *, int *const *);
void count_a(int *);
void count_b(int *);
void get_callback(Transform *);
void anonymous_pointer(int (*)(int), int *, const int *);
int fresh_entry(int);
void raw_fresh(int *dst, const int *value) { *dst = *value + 2; }

static jmp_buf landing;
static int home;

void get_mark(char (**address)[3]);
void call_escape(const int *code);
void escape(int code) {
    home = code;
    longjmp(landing, 1);
}

Pair combine(Pair p, Small n, _Bool plus) {
    p.x += plus ? n : -n;
    p.d *= 0.5;
    return p;
}

Packed change(Packed p, int *a, int *b) {
    if (a != b || a != &home) return (Packed){0, 0};
    *a = p.count;
    *b += 7;
    return (Packed){p.tag + 1, *a};
}

Large rotate(Large value) {
    value.p.d += value.words[1];
    value.words[3] += value.p.x;
    return value;
}

int promoted(int marker, ...) {
    va_list ap;
    va_start(ap, marker);
    int small = va_arg(ap, int);
    double real = va_arg(ap, double);
    Packed packed = va_arg(ap, Packed);
    va_end(ap);
    return marker == 123 && small == -11 && real == 2.5 && packed.tag == 9 && packed.count == 52;
}

void write_then_jump(int *a, int *b) {
    *a = 64;
    *b += a == b ? 3 : 0;
    longjmp(landing, 1);
}

void raw_pair(Pair *out, const Pair *input, const Small *n, const _Bool *plus) {
    *out = (Pair){input->d * 3, input->x + (*plus ? *n : -*n)};
}

void raw_packed(Packed *out, const Packed *value, int *const *address) {
    **address = value->count + 10;
    Packed result = {value->tag + 2, **address};
    memcpy(out, &result, sizeof(result));
}

void raw_notify(int *const *address) { **address += 8; }

extern void call_text(int *dst, const char *const *message);
extern void count_c(int *dst);
extern void read_cell(int *dst);
extern void get_cell(int **dst);
extern void read_value(int *dst);

int check(void) {
    int from = -4, to = 0;
    const char *text = "Ac";
    call_text(&to, &text);
    if (to != 'A' + 2 * 'c') return 45;
    anonymous_pointer(fresh_entry, &to, &from);
    if (to != -2 || fresh_entry(19) != 21) return 44;
    Pair input = {22, 6}, output;
    Small n = -11;
    _Bool plus = 1;
    call_pair(&output, &input, &n, &plus);
    if (output.x != -5 || output.d != 11 || input.x != 6 || input.d != 22) return 1;
    plus = 0;
    Transform fn;
    get_callback(&fn);
    if (fn != callback) return 2;
    call_indirect(fn, &output, &input, &n, &plus);
    if (output.x != 17 || output.d != 66) return 2;
    Pair direct = callback(input, n, 1);
    if (direct.d != 66 || direct.x != -5) return 3;
    Packed packed = {9, 52};
    Packed *fresh = malloc(sizeof(*fresh));
    if (!fresh) return 4;
    int *first = &home, *second = &home;
    call_packed(fresh, &packed, &first, &second);
    int valid = fresh->count == 59 && fresh->tag == 10 && home == 59;
    free(fresh);
    if (!valid || packed.count != 52) return 5;
    Packed copied = packed_callback(packed, &home);
    if (copied.count != 62 || copied.tag != 11 || home != 62) return 6;
    notify(&home);
    if (home != 70 || invert(-37) != 37 || invert(120) != -120) return 7;
    int marker = 123, promoted_ok;
    Real real = 2.5f;
    call_variadic(&promoted_ok, &marker, &n, &real, &packed);
    if (promoted_ok != 1) return 8;
    call_legacy(&promoted_ok, &n, &real);
    if (promoted_ok != 1) return 49;
    Large before = {{2, 11}, {3, 5, 7, 9}}, after;
    call_large(&after, &before);
    if (before.words[3] != 9 || after.words[3] != 20 || after.p.d != 7) return 9;
    int a, b;
    count_a(&a);
    count_b(&b);
    if (a != 1 || b != 2) return 10;
    count_c(&a);
    if (a != 3) return 46;
    int *p;
    read_cell(&a);
    get_cell(&p);
    if (a != 6 || *p != 7) return 47;
    *p = 40;
    read_value(&b);
    if (b != 58 || *p != 41) return 48;
    char (*literal)[3] = NULL;
    get_mark(&literal);
    if (!literal || memcmp(*literal, "ok", 3)) return 50;
    if (!setjmp(landing)) {
        call_escape(&marker);
        return 51;
    }
    if (home != 123) return 52;
    if (!setjmp(landing)) {
        call_jump(&first, &second);
        return 11;
    }
    return home == 67 ? 0 : 12;
}

#ifndef __wasm__
int main(void) { return check(); }
#endif
