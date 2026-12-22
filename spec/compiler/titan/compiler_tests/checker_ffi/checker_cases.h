/* C declarations shared by the checker cases ported from 0.6. */
#ifndef CHECKER_CASES_H
#define CHECKER_CASES_H
extern int test_errno;
extern int ffi_count;
typedef struct ffi_file ffi_file;
typedef struct ffi_left ffi_left;
typedef struct ffi_right ffi_right;
extern void ffi_consume(void *pointer);
extern void *ffi_allocate(void);
extern char *ffi_copy(char *target, const char *source);
extern int ffi_compare(const char *left, const char *right);
typedef enum { RED, GREEN, BLUE } Color;
float _Complex frob(float _Complex x);
int dbl(int x);
extern int *cmp_int_ptr;
extern double *cmp_double_ptr;
struct cmp_left { int x; };
struct cmp_right { int x; };
extern struct cmp_left *cmp_left_ptr;
extern struct cmp_right *cmp_right_ptr;
typedef int (*cmp_unary)(int);
typedef int (*cmp_binary)(int, int);
extern cmp_unary cmp_u;
extern cmp_binary cmp_b;
typedef int (*cmp_unary_const)(const int);
typedef int (*cmp_reader)(const int *);
typedef int (*cmp_writer)(int *);
extern cmp_unary_const cmp_uc;
extern cmp_reader cmp_r;
extern cmp_writer cmp_w;
#endif
