/* C declarations of the checker semantics cases. */
#ifndef CHECKER_SEMANTICS_H
#define CHECKER_SEMANTICS_H
typedef int ffi_int;
typedef double ffi_double;
typedef void *ffi_void_ptr;
typedef ffi_int *ffi_int_ptr;
typedef int test_array[2];
typedef struct test_record { int field; } test_record;
static ffi_int_ptr ffi_next(void) { return 0; }
static void ffi_close(void) {}

#define COUNT (2U + 3U)
#define NEGATIVE (-1)
#define ZERO 0
#define HUGE 18446744073709551615ULL
#define TRUNCATED 257U
static int changing_count;
#define DYNAMIC changing_count

typedef enum { SOURCE_ALIAS_ZERO = 0,
    SOURCE_ALIAS_WIDE = 0x8000000000000000ULL }
    source_alias_wide_enum;
struct SourceProbeInputLeft { int value; };
struct SourceProbeInputRight { int value; };
extern struct SourceProbeInputLeft *source_probe_input_left(void);

typedef struct da_pair { int x; int y; } da_pair;
typedef struct da_const_ptr_field { const int *ptr; } da_const_ptr_field;
typedef union da_num { int i; double d; } da_num;
typedef enum da_kind { DA_A = 1, DA_B = 2 } da_kind;
static da_pair da_make_pair(void) { da_pair p = {1, 2}; return p; }
static da_const_ptr_field da_make_cp(void) { da_const_ptr_field c = {0}; return c; }
static da_num da_make_num(void) { da_num u; u.i = 7; return u; }
static da_kind da_make_kind(void) { return DA_A; }

typedef void da_void;
typedef int da_raw_fn(int);

typedef int da_arr[4];
typedef struct da_fam { int len; int data[]; } da_fam;
typedef struct da_plain { int x; } da_plain;
typedef const da_plain da_const_plain;
typedef const int da_const_int;
typedef struct da_const_field { da_const_int x; } da_const_field;
typedef struct da_const_arr_field { const int xs[3]; } da_const_arr_field;
typedef struct da_nested_const { da_const_field inner; } da_nested_const;
typedef struct da_nested_fam { da_fam inner; } da_nested_fam;
typedef union da_const_union { da_const_int x; int y; } da_const_union;

typedef struct da_inner_plain { int x; } da_inner_plain;
typedef struct da_inline_const { const int n; } da_inline_const;
typedef struct da_nested_inline_const {
    struct { const int n; } inner;
} da_nested_inline_const;
typedef union da_inline_const_union {
    const int a;
    int b;
} da_inline_const_union;
typedef struct da_nested_const_union {
    da_inline_const_union u;
} da_nested_const_union;
typedef struct da_const_tag_member {
    const struct da_inner_plain p;
} da_const_tag_member;
typedef struct da_const_ptr_member {
    int * const p;
} da_const_ptr_member;
typedef struct da_const_ptr_to_const {
    const int * const p;
} da_const_ptr_to_const;
typedef struct da_const_fnptr {
    int (* const fn)(int);
} da_const_fnptr;
typedef struct da_const_ptr_arr {
    int * const a[3];
} da_const_ptr_arr;
typedef struct da_anon_struct_const {
    struct { const int x; };
} da_anon_struct_const;
typedef struct da_anon_const_bitfield {
    const int : 4;
    int x;
} da_anon_const_bitfield;

typedef struct da_ptr_to_const {
    const int *p;
    int x;
} da_ptr_to_const;
typedef struct da_mut_fnptr {
    int (*fn)(int);
} da_mut_fnptr;
typedef struct da_ptr_to_const_arr {
    const int *a[3];
} da_ptr_to_const_arr;
typedef struct da_anon_mut_bitfield {
    int : 4;
    int x;
} da_anon_mut_bitfield;

static da_ptr_to_const da_get_p2c(void) { da_ptr_to_const s = {0, 1}; return s; }
static da_mut_fnptr da_get_fn(void) { da_mut_fnptr s = {0}; return s; }
static da_ptr_to_const_arr da_get_pa(void) { da_ptr_to_const_arr s = {{0}}; return s; }
static da_anon_mut_bitfield da_get_bf(void) { da_anon_mut_bitfield s = {2}; return s; }

typedef int da_int;

typedef struct da_box { int n; } da_box;
static int da_read(const da_box *b) { return b->n; }
static void da_fill(da_box *b) { b->n = 1; }

#endif
