#ifndef TITAN_LLVM_H
#define TITAN_LLVM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

struct titan_clang_request;
struct titan_llvm_storage;

/* All inputs are borrowed for one call. Machine strings are NUL-terminated;
 * the command stream never contains a process address or an LLVM handle. */
typedef struct titan_llvm_target {
    const char *triple;
    const char *cpu;
    const char *features;
    const char *data_layout;
    int optimized;
    int emit_ir;
    const struct titan_clang_request *adapters;
} titan_llvm_target;

typedef struct titan_llvm_result {
    const void *object;
    size_t object_length;
    const char *ir_text;
    size_t ir_length;
    const char *error;
    size_t error_length;
    struct titan_llvm_storage *storage;
} titan_llvm_result;

/* Zero on success. The result owns every returned byte, including diagnostics.
 * Dispose on either outcome. Disposal of an already disposed result is safe. */
int titan_llvm_emit(const titan_llvm_target *target, const void *commands,
                    size_t length, titan_llvm_result *out);
void titan_llvm_dispose(titan_llvm_result *out);

#ifdef __cplusplus
}
#endif
#endif
