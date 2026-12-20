#define JUNK_PASTE(a, b) a ## b
int JUNK_PASTE(test, AAAAAA);
int JUNK_PASTE(other, test);
#include "macro_tags_paste.h"
