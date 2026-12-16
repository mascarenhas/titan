typedef struct Inner { int leaf; } Inner;
typedef struct Outer { Inner inner; int plain; unsigned bits:3; int items[4]; } Outer;
#define PROJECTED inner.leaf
struct Incomplete;
typedef struct CompPt { int x; int y; } CompPt;
typedef struct CompAnon {
  int tag;
  union {
    int first;
    int second;
    struct { int a; int b; };
  };
  CompPt p;
} CompAnon;
#define cpx p.x
