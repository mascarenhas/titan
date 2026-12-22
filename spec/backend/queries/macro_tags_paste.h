#define CAT_PASTE(a, b) a ## b
#define FIELD_PASTE(NAME) CAT_PASTE(str, uct) { int NAME; } NAME;
#define BUNDLE_PASTE FIELD_PASTE(x) FIELD_PASTE(y)
typedef struct { BUNDLE_PASTE } Pasted;
