#ifndef TITAN_BRIDGE_CLANG_H
#define TITAN_BRIDGE_CLANG_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum titan_clang_direction {
    TITAN_CLANG_FORWARD, TITAN_CLANG_INDIRECT, TITAN_CLANG_REVERSE, TITAN_CLANG_PUBLIC_REVERSE,
    TITAN_CLANG_DESIGNATOR, TITAN_CLANG_READ, TITAN_CLANG_PLACE
} titan_clang_direction;

/* For forward and reverse, declaration names a C prototype in this unit.
 * For indirect, it names a function-pointer typedef instead. The pointer
 * contract is void bridge([callee,] [result *,] const arg *, ...). Reverse
 * defines the original C entry and calls bridge; forward defines bridge.
 * signature, if supplied, is a typed witness, not C source: u8 presence,
 * optional function type, u32 extra_count, then pre-promotion C types.
 * A designator is an object-like function alias in this same unit.
 * READ and PLACE return a typed snapshot or the address of an lvalue;
 * a single extra type, without a function signature, describes the result.
 * The header is authoritative for a named prototype. */
typedef struct titan_clang_adapter {
    titan_clang_direction direction;
    const char *declaration;
    const char *bridge;
    const uint8_t *signature;
    size_t signature_length;
} titan_clang_adapter;

typedef enum titan_clang_namespace {
    TITAN_CLANG_ORDINARY, TITAN_CLANG_TAG, TITAN_CLANG_MACRO,
    TITAN_CLANG_TYPE_NAME, /* query only; select typedef first, then tag */
    TITAN_CLANG_VALUE_NAME /* query only; select macro first, then value */
} titan_clang_namespace;

typedef struct titan_clang_question {
    const char *name;
    titan_clang_namespace space;
} titan_clang_question;

/* Presence requests observations even for a header-only (zero-name) query. */
typedef struct titan_clang_batch {
    const char *const *roots;
    size_t root_count;
    const titan_clang_question *questions;
    size_t question_count;
} titan_clang_batch;

/* A logical C translation unit. The caller supplies the Clang executable path
 * for resource discovery and the pack's ordered flags, headers and defines.
 * The source may contain NULs; all other input strings are NUL-terminated. */
typedef struct titan_clang_request {
    const char *driver;
    const char *triple;
    const char *filename;
    const char *source;
    size_t source_length;
    const char *const *args;
    size_t arg_count;
    const char *const *types; /* file-scope typedefs or record tags, in order */
    size_t type_count;
    const titan_clang_batch *batch;
    const titan_clang_adapter *adapters;
    size_t adapter_count;
    /* Native-only LLVMModuleRef, borrowed for the call. Required for adapters.
     * Its context, triple and data layout are the emission job's. Discard the
     * job on link failure. No LLVM handle enters the portable protocol. */
    struct LLVMOpaqueModule *destination;
} titan_clang_request;

typedef enum titan_clang_sign {
    TITAN_CLANG_NON_INTEGER, TITAN_CLANG_SIGNED, TITAN_CLANG_UNSIGNED
} titan_clang_sign;

typedef struct titan_clang_field {
    const char *name;
    uint64_t offset_bits;
    uint64_t width_bits; /* allocation width for bit-fields; zero for a FAM */
    unsigned alignment_bits; /* effective alignment; zero for bit-fields */
    titan_clang_sign signedness;
    int is_bit_field;
    int is_flexible;
} titan_clang_field;

typedef struct titan_clang_layout {
    const char *name;
    uint64_t size_bits;
    unsigned alignment_bits;
    titan_clang_sign signedness;
    unsigned rank; /* C conversion rank within integer or floating family */
    const titan_clang_field *fields;
    size_t field_count;
} titan_clang_layout;

typedef struct titan_clang_result {
    const char *triple;
    const char *data_layout;
    const char *object_format;
    unsigned pointer_bits;
    unsigned long_bits;
    int little_endian;
    const titan_clang_layout *types;
    size_t type_count;
    const char *answer; /* detached declaration and observation stream */
    size_t answer_length;
    size_t failed_question; /* one-based; zero denotes the environment */
    const char *error;
    struct titan_clang_storage *storage;
} titan_clang_result;

/* Returns zero on success. All result data is detached from Clang and owned
 * by out until dispose. Dispose on both success and failure. */
int titan_clang_run(const titan_clang_request *request, titan_clang_result *out);
void titan_clang_dispose(titan_clang_result *out);

#ifdef __cplusplus
}
#endif
#endif
