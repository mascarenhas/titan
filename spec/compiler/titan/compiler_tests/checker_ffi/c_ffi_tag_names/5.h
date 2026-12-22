struct object_name { int new; int new_array; int alignof; };
static struct object_name object_name = { 3, 5, 7 };

struct int_name { int value; };
static int int_name = 7;

struct enum_name { int value; };
enum { enum_name = 11 };

struct macro_name { int value; };
#define macro_name 13
