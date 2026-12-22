struct stat { int new; int value; };
static int stat(void) { return 9; }
static struct stat make_stat(void) {
    struct stat value = { 4, 5 };
    return value;
}
