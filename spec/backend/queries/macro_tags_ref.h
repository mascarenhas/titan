#define PTR ((struct Pending *)0)
#define PROTO(N) void N(struct Parameter *p);
#define BOTH PROTO(first) PROTO(second)
BOTH
