/* C -> canonical Clang entry -> raw LLVM implementation -> Clang forward
 * bridge -> one header-local counter. The implementation carries no state. */
extern int read_counter(void);

int run_counter(void) {
    if (read_counter() != 1) return 1;
    return read_counter() == 2 ? 0 : 2;
}

#ifndef __wasm__
int main(void) { return run_counter(); }
#endif
