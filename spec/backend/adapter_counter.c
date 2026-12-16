/* C -> canonical Clang entry -> raw LLVM implementation -> Clang forward
 * bridge -> one header-local counter. The implementation carries no state. */
extern int read_counter(void);
extern const struct RawDescriptor {
    int (*const call)(void);
} raw_descriptor;

int run_counter(void) {
    if (raw_descriptor.call != read_counter) return 3;
    if (read_counter() != 1) return 1;
    return raw_descriptor.call() == 2 ? 0 : 2;
}

#ifndef __wasm__
int main(void) { return run_counter(); }
#endif
