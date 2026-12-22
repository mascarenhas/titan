struct stat { int new; };
static int stat(void) { return 31; }
struct external_stat { int value; };
extern int external_stat(void);
int external_stat(void) { return 37; }
static struct stat make_stat(void) {
    struct stat result = { 47 };
    return result;
}
