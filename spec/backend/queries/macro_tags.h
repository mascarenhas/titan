#define TEST_TTY_PRIVATE_FIELDS \
  union {                       \
    struct {                    \
      union {                   \
        int raw;                \
        char flag;              \
      } mode;                   \
    } rd;                       \
    int fallback;               \
  } tty;

#define TEST_PIPE_CONN_FIELDS   \
  union {                       \
    int payload;                \
    short code;                 \
  } frame;                      \
  int tag;

#define TEST_PIPE_PRIVATE_FIELDS \
  union {                        \
    struct {                     \
      TEST_PIPE_CONN_FIELDS      \
    } conn;                      \
    int raw;                     \
  } pipe;

#define TEST_REQ_PRIVATE_FIELDS \
  struct { int a; } io;         \
  struct { double b; } connect;

#define TEST_DUP(X)             \
  struct { X } first;           \
  struct { X } second;

#define TEST_SUB struct { int x; }
#define TEST_OUTER struct { TEST_SUB a; TEST_SUB b; } outer;

struct TtyHandle {
  TEST_TTY_PRIVATE_FIELDS
};

struct PipeHandle {
  TEST_PIPE_PRIVATE_FIELDS
};

struct ReqHandle {
  TEST_REQ_PRIVATE_FIELDS
};

struct DupArg {
  TEST_DUP(struct { int v; } inner;)
};

struct OuterSub {
  TEST_OUTER
};

#define TEST_SUB_NAMED(N) struct { int N; } N;
#define TEST_PAIR TEST_SUB_NAMED(first) TEST_SUB_NAMED(second)
#define TEST_FORWARD(X) X
#define TEST_DUPSTEP(X) TEST_FORWARD(X)
#define TEST_DIRECT struct { int value; }
#define TEST_COMPOSITE(A, B) A first; B second;

struct ForwardPair {
  TEST_FORWARD(TEST_PAIR)
};

struct TwoStepPair {
  TEST_DUPSTEP(TEST_PAIR)
};

struct ForwardComposite {
  TEST_FORWARD(TEST_COMPOSITE(TEST_DIRECT, TEST_DIRECT))
};

#define TEST_CAT(a, b) a ## b
#define TEST_PASTE_FIELD(NAME) TEST_CAT(str, uct) { int NAME; } NAME;
#define TEST_PASTE_BUNDLE TEST_PASTE_FIELD(x) TEST_PASTE_FIELD(y)

struct Pasted {
  TEST_PASTE_BUNDLE
};

struct PlainAnon {
  struct { int p; } inner;
};
