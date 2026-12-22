extern int zero(void);
extern int old();
extern int unnamed(int);
extern int partial(int first, int);
extern int duplicate(int same, int same);
extern int conflict(int first, int second);
extern int conflict(int left, int right);
extern int conflict(int first, int second);
extern int upgrade();
extern int upgrade(int left, int right);
extern int keep(int left, int right);
extern int keep(int, int right);
#define alias keep

#if BAD == 1
int invalid(int x, int x) { return x; }
#elif BAD == 2
extern double partial(double, double);
#endif
