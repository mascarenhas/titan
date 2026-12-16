typedef int callable_int;
typedef int *callable_int_ptr;
typedef int (*callable_unary)(int);
extern double callable_abs(double value);
extern int callable_negate(int value);
extern callable_int callable_add(callable_int left, callable_int right);
extern callable_int callable_sum(callable_int first, ...);
extern int callable_values[4];
extern callable_int_ptr callable_next(void);
