struct Shared { int count; };
static struct Shared make_shared(void) {
    struct Shared item = { 12 };
    return item;
}
