#include "llvm_internal.h"
#include "llvm_ops.h"
#ifndef TITAN_LLVM_WASM_ONLY
#include "clang.h"
#endif
#include <llvm-c/DebugInfo.h>
#include <llvm-c/Target.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

/* No command carries a handle. A value belongs to one function (or is an
 * immutable constant). Metadata has its own kind and containing subprogram. */
typedef struct { const uint8_t *at; size_t left; bool bad; } Reader;
typedef struct { const char *data; uint32_t size; } Bytes;
typedef struct {
    LLVMValueRef ref;
    const uint8_t *parameters;
    uint8_t result, extension, linkage;
} Function;
typedef struct { LLVMBasicBlockRef ref; uint32_t owner; bool started; } Block;
typedef struct {
    LLVMValueRef ref;
    uint32_t owner, extent;
    uint8_t type, depth;
    bool incoming, bytes, external;
} Value;
enum MetaKind { FILE_NODE = 1, SCOPE, LOCATION };
typedef struct { LLVMMetadataRef ref; uint32_t owner; unsigned kind, depth; } Metadata;
typedef struct {
    LLVMContextRef context;
    LLVMModuleRef module;
    LLVMBuilderRef builder;
    LLVMBuilderRef storage;
    LLVMDIBuilderRef di;
    LLVMTypeRef types[TLB_TYPE_COUNT];
    int optimized;
    bool unit, metadata_section;
    Block *current;
    Function *functions;
    Block *blocks;
    Value *values;
    Metadata *metadata;
    uint32_t function_count, block_count, value_count, metadata_count;
    uint32_t globals_size, storage_size;
    const struct titan_clang_request *adapters;
    LLVMValueRef **relocations;
    void *scratch;
    size_t capacity;
} Job;

#define REQUIRE(condition, message) do { if (!(condition)) return (message); } while (0)

static const uint8_t *take(Reader *r, size_t n) {
    if (r->bad || n > r->left) { r->bad = true; return NULL; }
    const uint8_t *p = r->at;
    r->at += n;
    r->left -= n;
    return p;
}

static uint8_t byte(Reader *r) {
    const uint8_t *p = take(r, 1);
    return p ? *p : 0;
}

static uint32_t word(Reader *r) {
    const uint8_t *p = take(r, 4);
    return p ? (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24 : 0;
}

static Bytes bytes(Reader *r) {
    uint32_t n = word(r);
    const uint8_t *p = take(r, n);
    return (Bytes){(const char *)p, n};
}

static bool end(const Reader *r) { return !r->bad && r->left == 0; }
static bool scalar(unsigned t) { return t > TLB_VOID && t < TLB_TYPE_COUNT; }
static bool integer(unsigned t) { return t >= TLB_I1 && t <= TLB_I64; }
static bool alignment(unsigned n) { return n && n <= 65536 && !(n & (n - 1)); }
static bool text(Bytes s) { return s.data && !memchr(s.data, 0, s.size); }

static void *reserve(Job *j, size_t n) {
    if (n > j->capacity) {
        void *buf = realloc(j->scratch, n);
        if (!buf) return NULL;
        j->scratch = buf;
        j->capacity = n;
    }
    return j->scratch;
}

static Function *function(Job *j, uint32_t id) {
    return id && id <= j->function_count && j->functions[id].ref ? &j->functions[id] : NULL;
}
static Block *block(Job *j, uint32_t id) {
    return id && id <= j->block_count && j->blocks[id].ref ? &j->blocks[id] : NULL;
}
static Value *destination(Job *j, uint32_t id) {
    return id && id <= j->value_count && !j->values[id].ref ? &j->values[id] : NULL;
}
static Value *value(Job *j, uint32_t id, uint32_t owner) {
    if (!id || id > j->value_count) return NULL;
    Value *v = &j->values[id];
    return v->ref && (!v->owner || v->owner == owner) && (!owner || !v->external) ? v : NULL;
}
static Metadata *metadata(Job *j, uint32_t id, enum MetaKind kind) {
    return id && id <= j->metadata_count && j->metadata[id].kind == (unsigned)kind ? &j->metadata[id] : NULL;
}

static bool valid_name(Job *j, Bytes name) {
    return name.size && name.size <= 65535 && text(name) && name.data[0] != '\1' &&
           !(name.size >= 5 && !memcmp(name.data, "llvm.", 5)) &&
           !(name.size >= 15 && !memcmp(name.data, ".titan.pending.", 15)) &&
           !LLVMGetNamedFunctionWithLength(j->module, name.data, name.size) &&
           !LLVMGetNamedGlobalWithLength(j->module, name.data, name.size);
}

static char *copy_name(Bytes name) {
    char *s = malloc((size_t)name.size + 1);
    if (!s) return NULL;
    memcpy(s, name.data, name.size);
    s[name.size] = '\0';
    return s;
}

static void visibility(Job *j, LLVMValueRef symbol, unsigned linkage) {
    const char *triple = LLVMGetTarget(j->module);
    if (linkage == TLB_LOCAL) LLVMSetLinkage(symbol, LLVMInternalLinkage);
    else if (linkage == TLB_EXPORT && strstr(triple, "-linux-")) LLVMSetVisibility(symbol, LLVMProtectedVisibility);
}

static LLVMAttributeRef attribute(Job *j, const char *name, uint64_t n) {
    unsigned kind = LLVMGetEnumAttributeKindForName(name, strlen(name));
    return LLVMCreateEnumAttribute(j->context, kind, n);
}

static bool valid_extension(unsigned type, unsigned ext) {
    return !ext || (ext <= TLB_ZEROEXT && integer(type) && type <= TLB_I32);
}

static void extensions(Job *j, const Function *fn, LLVMValueRef call) {
    unsigned count = LLVMCountParams(fn->ref);
    for (unsigned i = 0; i <= count; i++) {
        unsigned ext = i ? fn->parameters[2 * (i - 1) + 1] : fn->extension;
        if (!ext) continue;
        LLVMAttributeRef attr = attribute(j, ext == TLB_SIGNEXT ? "signext" : "zeroext", 0);
        if (call) LLVMAddCallSiteAttribute(call, i, attr);
        else LLVMAddAttributeAtIndex(fn->ref, i, attr);
    }
}

static bool wasm_triple(const char *triple) {
    return (strncmp(triple, "wasm32", 6) == 0 && (triple[6] == '\0' || triple[6] == '-')) ||
           (strncmp(triple, "wasm64", 6) == 0 && (triple[6] == '\0' || triple[6] == '-'));
}

static const char *declare(Job *j, Reader *r) {
    uint32_t id = word(r);
    Bytes name = bytes(r);
    unsigned linkage = byte(r), flags = byte(r), result = byte(r), ext = byte(r);
    uint32_t n = word(r);
    const char *triple = LLVMGetTarget(j->module);
    bool wasm = wasm_triple(triple);
    REQUIRE(id && id <= j->function_count && !j->functions[id].ref, "invalid or duplicate function ID");
    REQUIRE(valid_name(j, name), "invalid or duplicate function name");
    REQUIRE(linkage <= TLB_IMPORT &&
            !(flags & ~(TLB_UWTABLE | TLB_NOINLINE | TLB_NOMERGE | TLB_NO_TAIL | TLB_HIDDEN |
                        TLB_WASM_EXPORT | TLB_WASM_IMPORT)) &&
            !(linkage == TLB_LOCAL && (flags & TLB_HIDDEN)) &&
            !((flags & TLB_WASM_EXPORT) && (linkage != TLB_EXPORT || (flags & TLB_HIDDEN) || !wasm)) &&
            !((flags & TLB_WASM_IMPORT) && (linkage != TLB_IMPORT || !wasm)),
            "invalid function flags");
    REQUIRE(result < TLB_TYPE_COUNT && valid_extension(result, ext), "invalid function return type or extension");
    REQUIRE(n <= 65535 && r->left == 2 * n && !r->bad, "invalid function arity");
    const uint8_t *parameters = take(r, 2 * n);
    LLVMTypeRef *types = reserve(j, n * sizeof(*types));
    REQUIRE(!n || types, "cannot allocate parameter list");
    for (uint32_t i = 0; i < n; i++) {
        unsigned tag = parameters[2 * i];
        REQUIRE(scalar(tag) && valid_extension(tag, parameters[2 * i + 1]), "invalid parameter type or extension");
        types[i] = j->types[tag];
    }
    LLVMTypeRef signature = LLVMFunctionType(j->types[result], types, n, 0);
    char *s = copy_name(name);
    REQUIRE(s, "cannot allocate function name");
    LLVMValueRef fn = LLVMAddFunction(j->module, s, signature);
    free(s);
    visibility(j, fn, linkage);
    if (flags & TLB_HIDDEN) LLVMSetVisibility(fn, LLVMHiddenVisibility);
    /* A program must be able to drop compiler accessors without also
     * dropping the native bodies and runtime resolver in the same object. */
    if (linkage != TLB_IMPORT && (strstr(triple, "-linux-") || strstr(triple, "-windows-"))) {
        char *section = reserve(j, (size_t)name.size + 7);
        REQUIRE(section, "cannot allocate function section name");
        memcpy(section, strstr(triple, "-windows-") ? ".text$" : ".text.", 6);
        memcpy(section + 6, name.data, name.size);
        section[6 + name.size] = 0;
        LLVMSetSection(fn, section);
    }
    j->functions[id] = (Function){fn, parameters, result, ext, linkage};
    extensions(j, &j->functions[id], NULL);
    if (flags & TLB_UWTABLE) LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex, attribute(j, "uwtable", 2));
    if (flags & TLB_NOINLINE) LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex, attribute(j, "noinline", 0));
    if (flags & TLB_NOMERGE) LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex, attribute(j, "nomerge", 0));
    if (flags & TLB_NO_TAIL) {
        const char key[] = "disable-tail-calls";
        LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex,
            LLVMCreateStringAttribute(j->context, key, sizeof(key) - 1, "true", 4));
    }
    /* The emitter calls this one only after an inline test of the metatable
     * fails. Without the attribute LLVM weighs both paths alike, and a loop
     * over records keeps its registers free for the call. */
    const char wrapped[] = "titan_wrapped_nominal";
    if (linkage == TLB_IMPORT && name.size == sizeof(wrapped) - 1 && !memcmp(name.data, wrapped, sizeof(wrapped) - 1))
        LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex, attribute(j, "cold", 0));
    if (flags & TLB_WASM_EXPORT) {
        const char key[] = "wasm-export-name";
        LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex,
            LLVMCreateStringAttribute(j->context, key, sizeof(key) - 1, name.data, name.size));
    }
    if (flags & TLB_WASM_IMPORT) {
        const char mod[] = "wasm-import-module", imp[] = "wasm-import-name";
        LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex,
            LLVMCreateStringAttribute(j->context, mod, sizeof(mod) - 1, "env", 3));
        LLVMAddAttributeAtIndex(fn, LLVMAttributeFunctionIndex,
            LLVMCreateStringAttribute(j->context, imp, sizeof(imp) - 1, name.data, name.size));
    }
    return NULL;
}

static const char *constant(Job *j, Reader *r, unsigned op) {
    Value *out = destination(j, word(r));
    REQUIRE(out, "invalid or repeated constant ID");
    out->extent = 8;
    if (op == TLB_CONSTANT) {
        unsigned t = byte(r);
        static const uint8_t widths[] = {0, 0, 1, 1, 2, 4, 8, 8};
        REQUIRE(scalar(t) && !r->bad && r->left == widths[t], "invalid constant type or width");
        uint64_t bits = 0;
        for (unsigned i = 0; i < widths[t]; i++) bits |= (uint64_t)byte(r) << (8 * i);
        REQUIRE(t != TLB_I1 || bits <= 1, "invalid predicate constant");
        out->type = t;
        if (t == TLB_POINTER) out->ref = LLVMConstNull(j->types[t]);
        else if (t == TLB_F64) out->ref = LLVMConstBitCast(LLVMConstInt(j->types[TLB_I64], bits, 0), j->types[t]);
        else out->ref = LLVMConstInt(j->types[t], bits, 0);
    } else if (op == TLB_ADDRESS) {
        Function *fn = function(j, word(r));
        REQUIRE(fn && end(r), "invalid function reference");
        out->type = TLB_POINTER;
        out->ref = fn->ref;
    } else if (op == TLB_BYTES) {
        Bytes data = bytes(r);
        REQUIRE(end(r), "invalid constant bytes");
        out->extent = data.size ? data.size : 1;
        out->depth = 1;
        out->bytes = true;
        out->ref = LLVMConstStringInContext2(j->context, data.data, data.size, 1);
    } else {
        uint32_t n = word(r);
        REQUIRE(n && n <= 65535 && r->left == n * 4 && !r->bad, "invalid constant aggregate count");
        LLVMValueRef *items = reserve(j, n * sizeof(*items));
        REQUIRE(items, "cannot allocate constant list");
        out->extent = 0;
        for (uint32_t i = 0; i < n; i++) {
            Value *item = value(j, word(r), 0);
            REQUIRE(item && item->depth < 48, "invalid or overly nested aggregate constant");
            REQUIRE(item->extent <= TITAN_LLVM_LIMIT - out->extent, "constant aggregate exceeds size budget");
            out->extent += item->extent;
            if (item->depth >= out->depth) out->depth = item->depth + 1;
            items[i] = item->ref;
            REQUIRE(!i || op == TLB_STRUCT || LLVMTypeOf(items[0]) == LLVMTypeOf(items[i]), "heterogeneous constant array");
        }
        out->ref = op == TLB_ARRAY ? LLVMConstArray2(LLVMTypeOf(items[0]), items, n)
                                    : LLVMConstStructInContext(j->context, items, n, 0);
    }
    return NULL;
}

static const char *global(Job *j, Reader *r) {
    Value *out = destination(j, word(r));
    Value *init = value(j, word(r), 0);
    Bytes name = bytes(r);
    unsigned linkage = byte(r), section = byte(r), align = word(r);
    REQUIRE(out && init && end(r) && valid_name(j, name), "invalid global constant");
    REQUIRE(linkage <= TLB_LOCAL && section <= TLB_METADATA && alignment(align), "invalid global properties");
    REQUIRE(init->extent <= TITAN_LLVM_LIMIT - j->globals_size, "global data exceeds size budget");
    j->globals_size += init->extent;
    if (section == TLB_METADATA) {
        REQUIRE(!j->metadata_section && align == 1 && init->bytes, "invalid metadata section");
        j->metadata_section = true;
    }
    char *s = copy_name(name);
    REQUIRE(s, "cannot allocate global name");
    LLVMValueRef g = LLVMAddGlobal(j->module, LLVMTypeOf(init->ref), s);
    free(s);
    LLVMSetInitializer(g, init->ref);
    LLVMSetGlobalConstant(g, 1);
    LLVMSetAlignment(g, align);
    visibility(j, g, linkage);
    if (section == TLB_METADATA) {
        const char *triple = LLVMGetTarget(j->module);
        LLVMSetSection(g, strstr(triple, "-apple-") ? "__TEXT,__titanmeta" :
                          strstr(triple, "-windows-") ? ".ttmeta" : ".titan.meta");
    }
    out->ref = g;
    out->type = TLB_POINTER;
    out->extent = 8;
    return NULL;
}

static void debug_flag(Job *j, const char *name, unsigned n) {
    LLVMValueRef number = LLVMConstInt(j->types[TLB_I32], n, 0);
    LLVMAddModuleFlag(j->module, LLVMModuleFlagBehaviorWarning, name, strlen(name), LLVMValueAsMetadata(number));
}

static const char *debug(Job *j, Reader *r, unsigned op) {
    uint32_t id = word(r);
    REQUIRE(id && id <= j->metadata_count && !j->metadata[id].ref, "invalid or duplicate metadata ID");
    Metadata *out = &j->metadata[id];
    if (op == TLB_FILE) {
        Bytes name = bytes(r), dir = bytes(r);
        REQUIRE(end(r) && name.size && text(name) && text(dir), "invalid debug file");
        out->kind = FILE_NODE;
        out->ref = LLVMDIBuilderCreateFile(j->di, name.data, name.size, dir.data, dir.size);
        if (!j->unit) {
            const char producer[] = "Titan 0.7";
            debug_flag(j, "Dwarf Version", 4);
            debug_flag(j, "Debug Info Version", LLVMDebugMetadataVersion());
            LLVMDIBuilderCreateCompileUnit(j->di, LLVMDWARFSourceLanguageC99, out->ref,
                producer, sizeof(producer) - 1, j->optimized, "", 0, 0, "", 0,
                LLVMDWARFEmissionFull, 0, 0, 0, "", 0, "", 0);
            j->unit = true;
        }
    } else if (op == TLB_SUBPROGRAM) {
        uint32_t owner = word(r);
        Function *fn = function(j, owner);
        Metadata *file = metadata(j, word(r), FILE_NODE);
        Bytes display = bytes(r);
        unsigned line = word(r);
        REQUIRE(end(r) && (!owner || (fn && fn->linkage != TLB_IMPORT)) &&
                file && display.size && text(display) && line, "invalid debug subprogram");
        REQUIRE(!fn || !LLVMGetSubprogram(fn->ref), "duplicate function subprogram");
        size_t len = 0;
        const char *name = fn ? LLVMGetValueName2(fn->ref, &len) : "";
        LLVMMetadataRef ty = LLVMDIBuilderCreateSubroutineType(j->di, file->ref, NULL, 0, LLVMDIFlagZero);
        out->kind = SCOPE;
        out->owner = owner;
        out->ref = LLVMDIBuilderCreateFunction(j->di, file->ref, display.data, display.size,
            name, len, file->ref, line, ty, !fn || fn->linkage == TLB_LOCAL, 1, line, LLVMDIFlagZero, j->optimized);
        if (fn) LLVMSetSubprogram(fn->ref, out->ref);
    } else {
        Metadata *parent = metadata(j, word(r), SCOPE);
        uint32_t second = word(r), line = word(r), column = word(r);
        REQUIRE(end(r) && parent && column <= 65535, "invalid debug scope or column");
        if (op == TLB_LEXICAL) {
            Metadata *file = metadata(j, second, FILE_NODE);
            REQUIRE(file && parent->depth < 128, "invalid or deeply nested lexical block");
            out->depth = parent->depth + 1;
            out->kind = SCOPE;
            out->owner = parent->owner;
            out->ref = LLVMDIBuilderCreateLexicalBlock(j->di, parent->ref, file->ref, line, column);
        } else {
            Metadata *inline_at = metadata(j, second, LOCATION);
            REQUIRE(!second || (inline_at && inline_at->depth < 128), "invalid inline origin");
            out->depth = inline_at ? inline_at->depth + 1 : 1;
            out->kind = LOCATION;
            out->owner = inline_at ? inline_at->owner : parent->owner;
            out->ref = LLVMDIBuilderCreateDebugLocation(j->context, line, column, parent->ref,
                                                        inline_at ? inline_at->ref : NULL);
        }
    }
    return NULL;
}

static const char *incoming(Job *j, Reader *r) {
    uint32_t id = word(r), n = word(r);
    REQUIRE(id && id <= j->value_count && n && n <= 65535 && r->left == n * 8 && !r->bad,
            "invalid PHI input list");
    Value *phi = &j->values[id];
    REQUIRE(phi->ref && LLVMIsAPHINode(phi->ref) && !phi->incoming, "invalid or repeated PHI inputs");
    LLVMValueRef *values = reserve(j, n * (sizeof(*values) + sizeof(LLVMBasicBlockRef)));
    REQUIRE(values, "cannot allocate PHI input list");
    LLVMBasicBlockRef *blocks = (LLVMBasicBlockRef *)(values + n);
    for (uint32_t i = 0; i < n; i++) {
        Block *from = block(j, word(r));
        Value *item = value(j, word(r), phi->owner);
        REQUIRE(from && from->owner == phi->owner && LLVMGetBasicBlockTerminator(from->ref), "invalid PHI predecessor");
        REQUIRE(item && item->type == phi->type, "PHI input type mismatch");
        blocks[i] = from->ref;
        values[i] = item->ref;
    }
    LLVMAddIncoming(phi->ref, values, blocks, n);
    phi->incoming = true;
    return NULL;
}

static const char *call(Job *j, Reader *r) {
    uint32_t owner = j->current->owner, id = word(r);
    Value *out = destination(j, id);
    Function *fn = function(j, word(r));
    uint32_t callee = word(r), count = word(r);
    REQUIRE(fn && count == LLVMCountParams(fn->ref) && !r->bad && r->left == count * 4, "call arity mismatch");
    REQUIRE(fn->result ? out != NULL : !id, "invalid call result");
    LLVMValueRef target = fn->ref;
    if (callee) {
        Value *indirect = value(j, callee, owner);
        REQUIRE(indirect && indirect->type == TLB_POINTER, "invalid indirect callee");
        target = indirect->ref;
    }
    LLVMValueRef *args = reserve(j, count * sizeof(*args));
    REQUIRE(!count || args, "cannot allocate call arguments");
    for (uint32_t i = 0; i < count; i++) {
        Value *arg = value(j, word(r), owner);
        REQUIRE(arg && arg->type == fn->parameters[2 * i], "call argument type mismatch");
        args[i] = arg->ref;
    }
    LLVMValueRef inst = LLVMBuildCall2(j->builder, LLVMGlobalGetValueType(fn->ref), target, args, count, "");
    extensions(j, fn, inst);
    if (out) { out->ref = inst; out->owner = owner; out->type = fn->result; }
    return NULL;
}

static const char *instruction(Job *j, Reader *r, unsigned op) {
    REQUIRE(j->current, "instruction is not inside a block");
    uint32_t owner = j->current->owner;
    LLVMBuilderRef b = j->builder;
    if (op == TLB_DEBUG) {
        uint32_t id = word(r);
        Metadata *loc = metadata(j, id, LOCATION);
        REQUIRE(end(r) && (!id || (loc && loc->owner == owner)), "invalid instruction location");
        LLVMSetCurrentDebugLocation2(b, loc ? loc->ref : NULL);
        return NULL;
    }
    if (op == TLB_CALL) return call(j, r);
    if (op == TLB_COPY || op == TLB_ZERO) {
        Value *to = value(j, word(r), owner);
        Value *from = op == TLB_COPY ? value(j, word(r), owner) : NULL;
        uint32_t count = word(r);
        REQUIRE(end(r) && to && to->type == TLB_POINTER && count && count <= TITAN_LLVM_LIMIT,
                "invalid memory operation");
        LLVMValueRef n = LLVMConstInt(j->types[TLB_I32], count, 0);
        if (op == TLB_COPY) {
            REQUIRE(from && from->type == TLB_POINTER, "invalid snapshot source");
            LLVMBuildMemCpy(b, to->ref, 1, from->ref, 1, n);
        } else LLVMBuildMemSet(b, to->ref, LLVMConstInt(j->types[TLB_I8], 0, 0), n, 1);
        return NULL;
    }
    if (op == TLB_STORE) {
        Value *ptr = value(j, word(r), owner), *item = value(j, word(r), owner);
        uint32_t align = word(r);
        REQUIRE(end(r) && ptr && ptr->type == TLB_POINTER && item && scalar(item->type) && alignment(align),
                "invalid store");
        LLVMSetAlignment(LLVMBuildStore(b, item->ref, ptr->ref), align);
        return NULL;
    }
    if (op == TLB_ATOMIC_INC || op == TLB_ATOMIC_ZERO) {
        Value *ptr = value(j, word(r), owner);
        REQUIRE(end(r) && ptr && ptr->type == TLB_POINTER, "invalid atomic counter pointer");
        if (op == TLB_ATOMIC_INC) {
            LLVMValueRef one = LLVMConstInt(j->types[TLB_I64], 1, 0);
            LLVMValueRef rmw = LLVMBuildAtomicRMW(b, LLVMAtomicRMWBinOpAdd, ptr->ref, one,
                                                  LLVMAtomicOrderingMonotonic, 0);
            LLVMSetAlignment(rmw, 8);
        } else {
            LLVMValueRef zero = LLVMConstInt(j->types[TLB_I64], 0, 0);
            LLVMValueRef st = LLVMBuildStore(b, zero, ptr->ref);
            LLVMSetOrdering(st, LLVMAtomicOrderingMonotonic);
            LLVMSetAlignment(st, 8);
        }
        return NULL;
    }
    if (op == TLB_RET || op == TLB_JUMP || op == TLB_BRANCH || op == TLB_UNREACHABLE) {
        if (op == TLB_RET) {
            uint32_t id = word(r);
            Value *result = value(j, id, owner);
            unsigned expected = j->functions[owner].result;
            REQUIRE(end(r) && (expected ? result && result->type == expected : !id), "return type mismatch");
            if (result) LLVMBuildRet(b, result->ref); else LLVMBuildRetVoid(b);
        } else if (op == TLB_UNREACHABLE) {
            REQUIRE(end(r), "invalid unreachable");
            LLVMBuildUnreachable(b);
        } else {
            Value *condition = op == TLB_BRANCH ? value(j, word(r), owner) : NULL;
            Block *yes = block(j, word(r));
            REQUIRE(yes && yes->owner == owner, "invalid branch target");
            if (op == TLB_BRANCH) {
                Block *no = block(j, word(r));
                REQUIRE(condition && condition->type == TLB_I1 && no && no->owner == owner && end(r),
                        "invalid conditional branch");
                LLVMBuildCondBr(b, condition->ref, yes->ref, no->ref);
            } else {
                REQUIRE(end(r), "invalid jump");
                LLVMBuildBr(b, yes->ref);
            }
        }
        j->current = NULL;
        return NULL;
    }
    Value *out = destination(j, word(r));
    REQUIRE(out, "invalid or repeated result ID");
    out->owner = owner;
    if (op == TLB_STORAGE) {
        unsigned size = word(r), align = word(r);
        REQUIRE(end(r) && size && size <= TITAN_LLVM_LIMIT - j->storage_size && alignment(align),
                "invalid native snapshot size or alignment");
        j->storage_size += size;
        LLVMBasicBlockRef entry = LLVMGetEntryBasicBlock(j->functions[owner].ref);
        LLVMValueRef first = LLVMGetFirstInstruction(entry);
        while (first && LLVMIsAPHINode(first)) first = LLVMGetNextInstruction(first);
        if (first) LLVMPositionBuilderBefore(j->storage, first);
        else LLVMPositionBuilderAtEnd(j->storage, entry);
        // PositionBefore can inherit a source location, while an empty entry
        // can retain the previous function's. A hoisted alloca has no source PC.
        LLVMSetCurrentDebugLocation2(j->storage, NULL);
        out->ref = LLVMBuildAlloca(j->storage, LLVMArrayType2(j->types[TLB_I8], size), "");
        LLVMSetAlignment(out->ref, align);
        out->type = TLB_POINTER;
        return NULL;
    }
    if (op == TLB_ALLOCA) {
        unsigned type = byte(r), align = word(r);
        REQUIRE(end(r) && scalar(type) && alignment(align), "invalid stack allocation");
        out->ref = LLVMBuildAlloca(b, j->types[type], "");
        LLVMSetAlignment(out->ref, align);
        out->type = TLB_POINTER;
        return NULL;
    }
    Value *a = value(j, word(r), owner);
    REQUIRE(a && scalar(a->type), "invalid or undefined operand");
    if (op == TLB_FNEG) {
        REQUIRE(end(r) && a->type == TLB_F64, "expected a floating operand");
        out->type = TLB_F64;
        out->ref = LLVMBuildFNeg(b, a->ref, "");
    } else if (op == TLB_PACK_F32 || op == TLB_UNPACK_F32) {
        LLVMTypeRef single = LLVMFloatTypeInContext(j->context);
        if (op == TLB_PACK_F32) {
            REQUIRE(end(r) && a->type == TLB_F64, "expected a double");
            out->type = TLB_I32;
            out->ref = LLVMBuildBitCast(b, LLVMBuildFPTrunc(b, a->ref, single, ""), j->types[TLB_I32], "");
        } else {
            REQUIRE(end(r) && a->type == TLB_I32, "expected float bits");
            out->type = TLB_F64;
            out->ref = LLVMBuildFPExt(b, LLVMBuildBitCast(b, a->ref, single, ""), j->types[TLB_F64], "");
        }
    } else if (op == TLB_SITO_F32 || op == TLB_UITO_F32) {
        REQUIRE(end(r) && integer(a->type), "expected integer for float");
        LLVMTypeRef single = LLVMFloatTypeInContext(j->context);
        LLVMValueRef f = op == TLB_SITO_F32 ? LLVMBuildSIToFP(b, a->ref, single, "")
                                            : LLVMBuildUIToFP(b, a->ref, single, "");
        out->type = TLB_I32;
        out->ref = LLVMBuildBitCast(b, f, j->types[TLB_I32], "");
    } else if (op == TLB_UITOFP) {
        REQUIRE(end(r) && integer(a->type), "expected unsigned integer");
        out->type = TLB_F64;
        out->ref = LLVMBuildUIToFP(b, a->ref, j->types[TLB_F64], "");
    } else if (op == TLB_FPTOSI || op == TLB_FPTOUI) {
        unsigned type = byte(r);
        REQUIRE(end(r) && a->type == TLB_F64 && integer(type), "invalid floating conversion");
        out->type = type;
        out->ref = op == TLB_FPTOSI ? LLVMBuildFPToSI(b, a->ref, j->types[type], "")
                                     : LLVMBuildFPToUI(b, a->ref, j->types[type], "");
    } else if (op == TLB_PTRTOINT) {
        unsigned type = byte(r);
        REQUIRE(end(r) && a->type == TLB_POINTER && (type == TLB_I32 || type == TLB_I64),
                "expected C pointer conversion");
        out->type = type;
        out->ref = LLVMBuildPtrToInt(b, a->ref, j->types[type], "");
    } else if (op >= TLB_F32_ADD && op <= TLB_F32_NEG) {
        REQUIRE(a->type == TLB_I32, "expected single-precision bit carrier");
        LLVMTypeRef single = LLVMFloatTypeInContext(j->context);
        LLVMValueRef left = LLVMBuildBitCast(b, a->ref, single, ""), result;
        if (op == TLB_F32_NEG) {
            REQUIRE(end(r), "trailing float operand");
            result = LLVMBuildFNeg(b, left, "");
        } else {
            Value *c = value(j, word(r), owner);
            REQUIRE(end(r) && c && c->type == TLB_I32, "expected single-precision bit carrier");
            LLVMValueRef right = LLVMBuildBitCast(b, c->ref, single, "");
            if (op == TLB_F32_ADD) result = LLVMBuildFAdd(b, left, right, "");
            else if (op == TLB_F32_SUB) result = LLVMBuildFSub(b, left, right, "");
            else if (op == TLB_F32_MUL) result = LLVMBuildFMul(b, left, right, "");
            else result = LLVMBuildFDiv(b, left, right, "");
        }
        out->type = TLB_I32;
        out->ref = LLVMBuildBitCast(b, result, j->types[TLB_I32], "");
    } else if (op == TLB_ATOMIC_LOAD) {
        REQUIRE(end(r) && a->type == TLB_POINTER, "invalid atomic counter load");
        out->ref = LLVMBuildLoad2(b, j->types[TLB_I64], a->ref, "");
        LLVMSetOrdering(out->ref, LLVMAtomicOrderingMonotonic);
        LLVMSetAlignment(out->ref, 8);
        out->type = TLB_I64;
    } else if (op == TLB_LOAD) {
        unsigned type = byte(r), align = word(r);
        REQUIRE(end(r) && scalar(type) && a->type == TLB_POINTER && alignment(align), "invalid load");
        out->ref = LLVMBuildLoad2(b, j->types[type], a->ref, "");
        LLVMSetAlignment(out->ref, align);
        out->type = type;
    } else if (op >= TLB_ZEXT && op <= TLB_SITOFP) {
        unsigned type = byte(r);
        REQUIRE(end(r) && scalar(type) && integer(a->type), "invalid integer conversion");
        out->type = type;
        if (op == TLB_SITOFP) {
            REQUIRE(type == TLB_F64, "expected a floating result");
            out->ref = LLVMBuildSIToFP(b, a->ref, j->types[type], "");
        } else if (op == TLB_TRUNC) {
            REQUIRE(integer(type) && type < a->type, "invalid integer truncation");
            out->ref = LLVMBuildTrunc(b, a->ref, j->types[type], "");
        } else {
            REQUIRE(integer(type) && type > a->type, "invalid integer extension");
            out->ref = op == TLB_ZEXT ? LLVMBuildZExt(b, a->ref, j->types[type], "")
                                      : LLVMBuildSExt(b, a->ref, j->types[type], "");
        }
    } else {
        Value *c = value(j, word(r), owner);
        REQUIRE(end(r) && c, "invalid binary operands");
        if ((op >= TLB_FADD && op <= TLB_FDIV) || (op >= TLB_FEQ && op <= TLB_FLE)) {
            REQUIRE(a->type == TLB_F64 && c->type == TLB_F64, "expected floating operands");
            out->type = op >= TLB_FEQ ? TLB_I1 : TLB_F64;
            if (op == TLB_FADD) out->ref = LLVMBuildFAdd(b, a->ref, c->ref, "");
            else if (op == TLB_FSUB) out->ref = LLVMBuildFSub(b, a->ref, c->ref, "");
            else if (op == TLB_FMUL) out->ref = LLVMBuildFMul(b, a->ref, c->ref, "");
            else if (op == TLB_FDIV) out->ref = LLVMBuildFDiv(b, a->ref, c->ref, "");
            else {
                LLVMRealPredicate predicate = op == TLB_FEQ ? LLVMRealOEQ : op == TLB_FNE ? LLVMRealUNE :
                                              op == TLB_FLT ? LLVMRealOLT : LLVMRealOLE;
                out->ref = LLVMBuildFCmp(b, predicate, a->ref, c->ref, "");
            }
        } else if (op >= TLB_AND && op <= TLB_ULT) {
            REQUIRE(integer(a->type) && a->type == c->type, "expected equal-width integer operands");
            out->type = op == TLB_ULT ? TLB_I1 : a->type;
            if (op == TLB_AND) out->ref = LLVMBuildAnd(b, a->ref, c->ref, "");
            else if (op == TLB_OR) out->ref = LLVMBuildOr(b, a->ref, c->ref, "");
            else if (op == TLB_XOR) out->ref = LLVMBuildXor(b, a->ref, c->ref, "");
            else out->ref = LLVMBuildICmp(b, LLVMIntULT, a->ref, c->ref, "");
        } else if (op >= TLB_SDIV && op <= TLB_LSHR) {
            REQUIRE(integer(a->type) && a->type == c->type, "expected promoted C integer operands");
            out->type = a->type;
            if (op == TLB_SDIV) out->ref = LLVMBuildSDiv(b, a->ref, c->ref, "");
            else if (op == TLB_UDIV) out->ref = LLVMBuildUDiv(b, a->ref, c->ref, "");
            else if (op == TLB_SREM) out->ref = LLVMBuildSRem(b, a->ref, c->ref, "");
            else if (op == TLB_UREM) out->ref = LLVMBuildURem(b, a->ref, c->ref, "");
            else if (op == TLB_SHL) out->ref = LLVMBuildShl(b, a->ref, c->ref, "");
            else if (op == TLB_ASHR) out->ref = LLVMBuildAShr(b, a->ref, c->ref, "");
            else out->ref = LLVMBuildLShr(b, a->ref, c->ref, "");
        } else if (op == TLB_GEP) {
            REQUIRE(a->type == TLB_POINTER && (c->type == TLB_I32 || c->type == TLB_I64), "invalid byte GEP");
            out->type = TLB_POINTER;
            out->ref = LLVMBuildGEP2(b, j->types[TLB_I8], a->ref, &c->ref, 1, "");
        } else {
            REQUIRE(a->type == c->type && (integer(a->type) ||
                    (a->type == TLB_POINTER && (op == TLB_EQ || op == TLB_NE))), "binary operand type mismatch");
            if (op == TLB_ADD || op == TLB_SUB || op == TLB_MUL) {
                out->type = a->type;
                if (op == TLB_ADD) out->ref = LLVMBuildAdd(b, a->ref, c->ref, "");
                else if (op == TLB_SUB) out->ref = LLVMBuildSub(b, a->ref, c->ref, "");
                else out->ref = LLVMBuildMul(b, a->ref, c->ref, "");
            } else {
                REQUIRE(op == TLB_SLT || op == TLB_EQ || op == TLB_NE, "unknown LLVM opcode");
                LLVMIntPredicate predicate = op == TLB_SLT ? LLVMIntSLT : op == TLB_EQ ? LLVMIntEQ : LLVMIntNE;
                out->type = TLB_I1;
                out->ref = LLVMBuildICmp(b, predicate, a->ref, c->ref, "");
            }
        }
    }
    return NULL;
}

static const char *command(Job *j, Reader *r, unsigned op) {
    if (op == TLB_EXTERNAL_ADDRESS) {
#ifdef TITAN_LLVM_WASM_ONLY
        return "external C addresses unavailable in the offline worker";
#else
        Value *out = destination(j, word(r));
        uint32_t index = word(r);
        REQUIRE(out && end(r) && j->adapters && index && index <= j->adapters->adapter_count &&
                j->adapters->adapter_count <= 65535 && j->adapters->adapters &&
                j->adapters->adapters[index - 1].direction == TITAN_CLANG_PUBLIC_REVERSE,
                "invalid public C address ordinal");
        if (!*j->relocations) {
            *j->relocations = calloc(j->adapters->adapter_count, sizeof(LLVMValueRef));
            REQUIRE(*j->relocations, "cannot allocate C address table");
        }
        LLVMValueRef *site = *j->relocations + index - 1;
        if (!*site) {
            *site = LLVMAddGlobal(j->module, j->types[TLB_I8], ".titan.pending.address");
            LLVMSetLinkage(*site, LLVMPrivateLinkage);
            LLVMSetInitializer(*site, LLVMConstNull(j->types[TLB_I8]));
        }
        out->ref = *site;
        out->external = true;
        out->type = TLB_POINTER;
        out->extent = 8;
        return NULL;
#endif
    }
    REQUIRE(op >= TLB_FUNCTION && op <= TLB_ATOMIC_ZERO, "unknown LLVM opcode");
    if (op == TLB_COUNTERS) {
        Value *out = destination(j, word(r));
        uint32_t count = word(r);
        REQUIRE(out && end(r) && count && count <= (TITAN_LLVM_LIMIT - j->globals_size) / 8,
                "invalid coverage counter table");
        j->globals_size += count * 8;
        LLVMTypeRef array = LLVMArrayType2(j->types[TLB_I64], count);
        out->ref = LLVMAddGlobal(j->module, array, ".titan.cov");
        LLVMSetLinkage(out->ref, LLVMInternalLinkage);
        LLVMSetInitializer(out->ref, LLVMConstNull(array));
        LLVMSetAlignment(out->ref, 8);
        out->type = TLB_POINTER;
        out->extent = 8;
        return NULL;
    }
    if (op == TLB_CELL) {
        Value *out = destination(j, word(r));
        REQUIRE(out && end(r) && j->globals_size <= TITAN_LLVM_LIMIT - 8, "invalid binding cell");
        j->globals_size += 8;
        out->ref = LLVMAddGlobal(j->module, j->types[TLB_POINTER], ".titan.raw");
        LLVMSetLinkage(out->ref, LLVMInternalLinkage);
        LLVMSetInitializer(out->ref, LLVMConstNull(j->types[TLB_POINTER]));
        out->type = TLB_POINTER;
        out->extent = 8;
        return NULL;
    }
    if (op == TLB_ELEMENT) {
        Value *out = destination(j, word(r)), *table = value(j, word(r), 0);
        uint32_t index = word(r);
        REQUIRE(end(r) && out && table && LLVMIsAGlobalVariable(table->ref), "invalid global array reference");
        LLVMTypeRef type = LLVMGlobalGetValueType(table->ref);
        REQUIRE(LLVMGetTypeKind(type) == LLVMArrayTypeKind && index < LLVMGetArrayLength2(type),
                "invalid global array index");
        LLVMValueRef path[2] = {LLVMConstInt(j->types[TLB_I32], 0, 0), LLVMConstInt(j->types[TLB_I32], index, 0)};
        out->ref = LLVMConstGEP2(type, table->ref, path, 2);
        out->type = TLB_POINTER;
        out->extent = 8;
        return NULL;
    }
    if (op == TLB_FUNCTION) return declare(j, r);
    if (op == TLB_PARAM) {
        Value *out = destination(j, word(r));
        uint32_t owner = word(r), index = word(r);
        Function *fn = function(j, owner);
        REQUIRE(out && fn && fn->linkage != TLB_IMPORT && index < LLVMCountParams(fn->ref) && end(r), "invalid parameter");
        out->owner = owner;
        out->ref = LLVMGetParam(fn->ref, index);
        out->type = fn->parameters[2 * index];
        return NULL;
    }
    if (op == TLB_BLOCK) {
        uint32_t id = word(r), owner = word(r);
        Function *fn = function(j, owner);
        REQUIRE(id && id <= j->block_count && !j->blocks[id].ref && fn && fn->linkage != TLB_IMPORT && end(r),
                "invalid or duplicate block");
        j->blocks[id].ref = LLVMAppendBasicBlockInContext(j->context, fn->ref, "");
        j->blocks[id].owner = owner;
        return NULL;
    }
    if (op == TLB_PHI) {
        Value *out = destination(j, word(r));
        Block *dest = block(j, word(r));
        unsigned type = byte(r);
        REQUIRE(out && dest && !j->current && !dest->started && scalar(type) && end(r), "invalid PHI declaration");
        LLVMPositionBuilderAtEnd(j->builder, dest->ref);
        LLVMSetCurrentDebugLocation2(j->builder, NULL);
        out->owner = dest->owner;
        out->type = type;
        out->ref = LLVMBuildPhi(j->builder, j->types[type], "");
        return NULL;
    }
    if (op == TLB_POSITION) {
        Block *dest = block(j, word(r));
        REQUIRE(dest && !dest->started && !j->current && end(r), "invalid block position");
        dest->started = true;
        j->current = dest;
        LLVMPositionBuilderAtEnd(j->builder, dest->ref);
        LLVMSetCurrentDebugLocation2(j->builder, NULL);
        return NULL;
    }
    if (op == TLB_INCOMING) return incoming(j, r);
    if (op == TLB_CONSTANT || (op >= TLB_ADDRESS && op <= TLB_ARRAY)) return constant(j, r, op);
    if (op == TLB_GLOBAL) return global(j, r);
    if (op >= TLB_FILE && op <= TLB_LOCATION) return debug(j, r, op);
    return instruction(j, r, op);
}

static const char *replay(Job *j, Reader *r) {
    unsigned major, minor, patch;
    LLVMGetVersion(&major, &minor, &patch);
    const uint8_t *magic = take(r, 4);
    uint32_t dialect = word(r);
    REQUIRE(magic && !memcmp(magic, TITAN_LLVM_MAGIC, 4) && dialect == (major | (minor << 16)) &&
            major == 23 && minor == 1, "wrong LLVM dialect or command version");
    Bytes name = bytes(r);
    REQUIRE(name.size && text(name), "invalid module identifier");
    LLVMSetModuleIdentifier(j->module, name.data, name.size);
    LLVMSetSourceFileName(j->module, name.data, name.size);
    j->function_count = word(r);
    j->block_count = word(r);
    j->value_count = word(r);
    j->metadata_count = word(r);
    uint32_t n = word(r);
    uint64_t count = (uint64_t)j->function_count + j->block_count + j->value_count + j->metadata_count;
    REQUIRE(!r->bad && count <= n && count <= 2 * 1024 * 1024 && n <= r->left / 5 && n <= 4 * 1024 * 1024,
            "invalid LLVM table or command count");
    j->functions = calloc((size_t)j->function_count + 1, sizeof(Function));
    j->blocks = calloc((size_t)j->block_count + 1, sizeof(Block));
    j->values = calloc((size_t)j->value_count + 1, sizeof(Value));
    j->metadata = calloc((size_t)j->metadata_count + 1, sizeof(Metadata));
    REQUIRE(j->functions && j->blocks && j->values && j->metadata, "cannot allocate LLVM job tables");
    for (uint32_t i = 0; i < n; i++) {
        unsigned op = byte(r);
        uint32_t size = word(r);
        Reader operands = {take(r, size), size, false};
        REQUIRE(!r->bad, "truncated LLVM command");
        const char *error = command(j, &operands, op);
        if (error) return error;
        REQUIRE(end(&operands), "wrong LLVM command length");
    }
    REQUIRE(end(r), "trailing LLVM command bytes");
    REQUIRE(!j->current, "unterminated LLVM block");
    for (uint32_t i = 1; i <= j->function_count; i++) {
        Function *fn = &j->functions[i];
        REQUIRE(fn->ref && (fn->linkage == TLB_IMPORT || LLVMCountBasicBlocks(fn->ref)), "missing LLVM function body");
    }
    for (uint32_t i = 1; i <= j->block_count; i++) REQUIRE(j->blocks[i].started, "undefined LLVM block");
    for (uint32_t i = 1; i <= j->value_count; i++) {
        Value *v = &j->values[i];
        REQUIRE(v->ref && (!LLVMIsAPHINode(v->ref) || v->incoming), "undefined value or missing PHI inputs");
    }
    for (uint32_t i = 1; i <= j->metadata_count; i++) REQUIRE(j->metadata[i].ref, "undefined debug metadata");
    return NULL;
}

const char *titan_llvm_replay(LLVMModuleRef module, const void *commands, size_t length,
                              const titan_llvm_target *target, LLVMValueRef **relocations) {
    LLVMContextRef ctx = LLVMGetModuleContext(module);
    Job j = {.context = ctx, .module = module, .optimized = target->optimized,
             .adapters = target->adapters, .relocations = relocations,
             .builder = LLVMCreateBuilderInContext(ctx), .storage = LLVMCreateBuilderInContext(ctx),
             .di = LLVMCreateDIBuilder(module),
             .types = {LLVMVoidTypeInContext(ctx), LLVMPointerTypeInContext(ctx, 0),
                       LLVMInt1TypeInContext(ctx), LLVMInt8TypeInContext(ctx), LLVMInt16TypeInContext(ctx),
                       LLVMInt32TypeInContext(ctx), LLVMInt64TypeInContext(ctx), LLVMDoubleTypeInContext(ctx)}};
    Reader r = {commands, length, false};
    const char *error = replay(&j, &r);
    LLVMDIBuilderFinalize(j.di);
    LLVMDisposeDIBuilder(j.di);
    LLVMDisposeBuilder(j.builder);
    LLVMDisposeBuilder(j.storage);
    free(j.scratch);
    free(j.functions);
    free(j.blocks);
    free(j.values);
    free(j.metadata);
    return error;
}
