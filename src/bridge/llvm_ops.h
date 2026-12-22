#ifndef TITAN_LLVM_OPS_H
#define TITAN_LLVM_OPS_H

/* Little-endian TLB version 1. Header: magic, u16 LLVM major and minor,
 * counted module name, u32 counts of functions, blocks, values, metadata and
 * commands. Commands: u8 opcode + u32 byte length + operands. Strings and
 * lists start with a u32 count. All IDs are u32 and one-based within their
 * own table; zero is allowed only where the operand is explicitly optional.
 * Functions, blocks and PHIs precede their uses. INCOMING follows terminators.
 * Type, predicate, visibility, extension and flag fields are bytes. */
#define TITAN_LLVM_MAGIC "TLB\1"
#define TITAN_LLVM_LIMIT (256u * 1024u * 1024u)

enum titan_llvm_type {
    TLB_VOID, TLB_POINTER, TLB_I1, TLB_I8, TLB_I16, TLB_I32, TLB_I64, TLB_F64,
    TLB_TYPE_COUNT
};
enum titan_llvm_linkage { TLB_EXPORT, TLB_LOCAL, TLB_IMPORT };
enum titan_llvm_extension { TLB_PLAIN, TLB_SIGNEXT, TLB_ZEROEXT };
enum titan_llvm_attribute {
    TLB_UWTABLE = 1, TLB_NOINLINE = 2, TLB_NOMERGE = 4, TLB_NO_TAIL = 8,
    TLB_HIDDEN = 16,      /* Non-interposable same-image source capability. */
    TLB_WASM_EXPORT = 32, /* WebAssembly reactor export matching symbol name. */
    TLB_WASM_IMPORT = 64  /* WebAssembly env.<name> host import. */
};
enum titan_llvm_section { TLB_RODATA, TLB_METADATA };
enum titan_llvm_op {
    TLB_FUNCTION = 1, /* function, name, linkage, flags, result type/ext, [type/ext] */
    TLB_PARAM,        /* value, function, zero-based index */
    TLB_BLOCK,        /* block, function */
    TLB_PHI,          /* value, block, type */
    TLB_POSITION,     /* block */
    TLB_INCOMING,     /* phi, [predecessor block, value] */
    TLB_CONSTANT,     /* value, type, exact little-endian bits (none for null) */
    TLB_ADD,          /* output, lhs, rhs */
    TLB_SUB,
    TLB_SLT,
    TLB_EQ,
    TLB_NE,
    TLB_ZEXT,         /* output, input, destination type */
    TLB_SEXT,
    TLB_TRUNC,
    TLB_SITOFP,
    TLB_GEP,          /* output, pointer, byte offset */
    TLB_ALLOCA,       /* output, type, u32 alignment */
    TLB_LOAD,         /* output, pointer, type, u32 alignment */
    TLB_STORE,        /* pointer, input, u32 alignment */
    TLB_CALL,         /* optional output, declared function, optional callee pointer, [argument] */
    TLB_JUMP,         /* block */
    TLB_BRANCH,       /* condition, yes block, no block */
    TLB_RET,          /* optional result */
    TLB_UNREACHABLE,
    TLB_FILE,         /* metadata, filename, directory; first file starts the compile unit */
    TLB_SUBPROGRAM,   /* metadata, function (0 = inline only), file, display name, line */
    TLB_LEXICAL,      /* metadata, parent scope, file, line, column */
    TLB_LOCATION,     /* metadata, scope, optional inlined-at, line, column */
    TLB_DEBUG,        /* optional location */
    TLB_ADDRESS,      /* value, function */
    TLB_BYTES,        /* value, byte string (no implied terminator) */
    TLB_STRUCT,       /* value, [constant field] */
    TLB_ARRAY,        /* value, [constant element] */
    TLB_GLOBAL,       /* value, initializer, name, linkage, section, u32 alignment */
    TLB_STORAGE,      /* value, u32 snapshot bytes, u32 alignment; in entry */
    TLB_MUL,          /* output, lhs, rhs; wrapping multiply */
    TLB_ELEMENT,      /* output, global array, u32 zero-based index */
    TLB_COPY,         /* destination, source, u32 byte count (possibly unaligned) */
    TLB_ZERO,         /* destination, u32 byte count */
    TLB_CELL,         /* pointer to an initially null image-local binding cell */
    TLB_PACK_F32,     /* output, double: IEEE float representation as i32 */
    TLB_UNPACK_F32,   /* output, i32: IEEE float representation to double */
    TLB_UITOFP,       /* output, unsigned integer to double */
    TLB_FPTOSI,       /* output, double, integer type */
    TLB_FPTOUI,       /* output, double, integer type */
    TLB_SITO_F32,     /* output, integer, rounded once to float bits */
    TLB_UITO_F32,
    TLB_FADD, TLB_FSUB, TLB_FMUL, TLB_FDIV, /* output, double lhs, double rhs */
    TLB_FNEG,                         /* output, double operand */
    TLB_AND, TLB_OR, TLB_XOR,         /* output, integer lhs, integer rhs */
    TLB_ULT,                         /* output, unsigned integer lhs, rhs */
    TLB_FEQ, TLB_FNE, TLB_FLT, TLB_FLE, /* output, double lhs, rhs */
    TLB_EXTERNAL_ADDRESS = 62, /* constant-only address, one-based public reverse adapter ordinal */
    TLB_SDIV, TLB_UDIV, TLB_SREM, TLB_UREM, /* signed/unsigned C integer operands */
    TLB_SHL, TLB_ASHR, TLB_LSHR, /* equal-width C operands, valid count required */
    TLB_PTRTOINT, /* pointer, i32 or i64 */
    TLB_F32_ADD, TLB_F32_SUB, TLB_F32_MUL, TLB_F32_DIV, TLB_F32_NEG, /* raw i32 bit carriers */
    TLB_COUNTERS,    /* value, u32 count: internal zero-initialized mutable [count x i64] */
    TLB_ATOMIC_INC,  /* pointer: monotonic atomicrmw add i64 1 */
    TLB_ATOMIC_LOAD, /* output, pointer: monotonic atomic load i64 */
    TLB_ATOMIC_ZERO  /* pointer: monotonic atomic store i64 0 */
};
#endif
