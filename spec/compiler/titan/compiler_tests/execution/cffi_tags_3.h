struct Opaque;
static struct Opaque *identity(struct Opaque *pointer);
static struct Opaque *identity(struct Opaque *pointer) {
    return pointer;
}
