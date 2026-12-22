/* Benchmark driver, not a public reader: operands are the trusted output of
 * llvm_sink.titan. Both paths share target selection, verification and emission. */
#include <llvm-c/Analysis.h>
#include <llvm-c/Core.h>
#include <llvm-c/DebugInfo.h>
#include <llvm-c/IRReader.h>
#include <llvm-c/Target.h>
#include <llvm-c/TargetMachine.h>
#include <llvm-c/Transforms/PassBuilder.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static void fail(const char *message) {
    fprintf(stderr, "%s\n", message ? message : "LLVM failure");
    exit(1);
}

typedef struct {
    const unsigned char *at, *end;
} Reader;

static const unsigned char *take(Reader *r, size_t size) {
    if (size > (size_t)(r->end - r->at)) fail("truncated command");
    const unsigned char *bytes = r->at;
    r->at += size;
    return bytes;
}

static const char *name(Reader *r) {
    const unsigned char *end = memchr(r->at, 0, r->end - r->at);
    if (!end) fail("unterminated name");
    return (const char *)take(r, end - r->at + 1);
}

static LLVMModuleRef replay(LLVMContextRef context, LLVMMemoryBufferRef buffer) {
    const unsigned char *start = (const unsigned char *)LLVMGetBufferStart(buffer);
    Reader r = { start, start + LLVMGetBufferSize(buffer) };
    if (memcmp(take(&r, 4), "TLO\1", 4)) fail("bad command version");
    LLVMModuleRef m = LLVMModuleCreateWithNameInContext("sink.titan", context);
    LLVMBuilderRef b = LLVMCreateBuilderInContext(context);
    LLVMDIBuilderRef di = LLVMCreateDIBuilder(m);
    LLVMTypeRef t[256] = {0};
    LLVMValueRef v[256] = {0};
    LLVMMetadataRef d[256] = {0};
    LLVMBasicBlockRef blocks[256] = {0};
    while (r.at < r.end) {
        const unsigned char *a;
        unsigned op = *take(&r, 1);
        switch (op) {
        case 'm': {
            a = take(&r, 1);
            const char *key = name(&r);
            LLVMValueRef n = LLVMConstInt(LLVMInt32TypeInContext(context), a[0], 0);
            LLVMAddModuleFlag(m, LLVMModuleFlagBehaviorWarning, key, strlen(key), LLVMValueAsMetadata(n));
            break;
        }
        case 'f': {
            a = take(&r, 1);
            const char *file = name(&r);
            const char *dir = name(&r);
            d[a[0]] = LLVMDIBuilderCreateFile(di, file, strlen(file), dir, strlen(dir));
            break;
        }
        case 'u': {
            a = take(&r, 1);
            const char *producer = name(&r);
            LLVMDIBuilderCreateCompileUnit(di, LLVMDWARFSourceLanguageC99, d[a[0]],
                producer, strlen(producer), 0, "", 0, 0, "", 0, LLVMDWARFEmissionFull,
                0, 1, 0, "", 0, "", 0);
            break;
        }
        case 't':
            a = take(&r, 2);
            d[a[0]] = LLVMDIBuilderCreateSubroutineType(di, d[a[1]], NULL, 0, LLVMDIFlagZero);
            break;
        case 'D': {
            a = take(&r, 4);
            const char *fn = name(&r);
            d[a[0]] = LLVMDIBuilderCreateFunction(di, d[a[1]], fn, strlen(fn), "", 0,
                d[a[1]], a[3], d[a[2]], 0, 1, a[3], LLVMDIFlagZero, 0);
            break;
        }
        case 'd': a = take(&r, 2); LLVMSetSubprogram(v[a[0]], d[a[1]]); break;
        case 'L':
            a = take(&r, 5);
            d[a[0]] = LLVMDIBuilderCreateLexicalBlock(di, d[a[1]], d[a[2]], a[3], a[4]);
            break;
        case 'l':
            a = take(&r, 5);
            d[a[0]] = LLVMDIBuilderCreateDebugLocation(context, a[2], a[3], d[a[1]], d[a[4]]);
            break;
        case 'i': a = take(&r, 2); t[a[0]] = LLVMIntTypeInContext(context, a[1]); break;
        case 'P': a = take(&r, 1); t[a[0]] = LLVMPointerTypeInContext(context, 0); break;
        case 'S': case 'T': {
            a = take(&r, op == 'S' ? 2 : 3);
            unsigned count = a[op == 'S' ? 1 : 2];
            const unsigned char *ids = take(&r, count);
            LLVMTypeRef types[256];
            for (unsigned i = 0; i < count; i++) types[i] = t[ids[i]];
            t[a[0]] = op == 'S' ? LLVMStructTypeInContext(context, types, count, 0)
                                : LLVMFunctionType(t[a[1]], types, count, 0);
            break;
        }
        case 'F': a = take(&r, 2); v[a[0]] = LLVMAddFunction(m, name(&r), t[a[1]]); break;
        case 'p': a = take(&r, 3); v[a[0]] = LLVMGetParam(v[a[1]], a[2]); break;
        case 'A': {
            a = take(&r, 3);
            const char *key = name(&r);
            unsigned kind = LLVMGetEnumAttributeKindForName(key, strlen(key));
            if (!kind) fail("unknown attribute");
            unsigned index = a[1] == 255 ? (unsigned)LLVMAttributeFunctionIndex : a[1];
            LLVMAttributeRef attr = LLVMCreateEnumAttribute(context, kind, a[2]);
            if (LLVMIsAFunction(v[a[0]])) LLVMAddAttributeAtIndex(v[a[0]], index, attr);
            else LLVMAddCallSiteAttribute(v[a[0]], index, attr);
            break;
        }
        case 'B': a = take(&r, 2); blocks[a[0]] = LLVMAppendBasicBlockInContext(context, v[a[1]], ""); break;
        case 'b':
            a = take(&r, 2);
            LLVMPositionBuilderAtEnd(b, blocks[a[0]]);
            LLVMSetCurrentDebugLocation2(b, d[a[1]]);
            break;
        case 'g': a = take(&r, 4); v[a[0]] = LLVMBuildStructGEP2(b, t[a[1]], v[a[2]], a[3], ""); break;
        case 'r':
            a = take(&r, 4);
            v[a[0]] = LLVMBuildLoad2(b, t[a[1]], v[a[2]], "");
            LLVMSetAlignment(v[a[0]], a[3]);
            break;
        case 'w': a = take(&r, 3); LLVMSetAlignment(LLVMBuildStore(b, v[a[0]], v[a[1]]), a[2]); break;
        case '?': a = take(&r, 3); LLVMBuildCondBr(b, v[a[0]], blocks[a[1]], blocks[a[2]]); break;
        case 'j': a = take(&r, 1); LLVMBuildBr(b, blocks[a[0]]); break;
        case 'c': {
            a = take(&r, 4);
            const unsigned char *ids = take(&r, a[3]);
            LLVMValueRef args[256];
            for (unsigned i = 0; i < a[3]; i++) args[i] = v[ids[i]];
            v[a[0]] = LLVMBuildCall2(b, t[a[1]], v[a[2]], args, a[3], "");
            break;
        }
        case '+': a = take(&r, 3); v[a[0]] = LLVMBuildAdd(b, v[a[1]], v[a[2]], ""); break;
        case '-': a = take(&r, 3); v[a[0]] = LLVMBuildSub(b, v[a[1]], v[a[2]], ""); break;
        case 'x': a = take(&r, 3); v[a[0]] = LLVMBuildSExt(b, v[a[1]], t[a[2]], ""); break;
        case 'h': a = take(&r, 2); v[a[0]] = LLVMBuildPhi(b, t[a[1]], ""); break;
        case 'e': a = take(&r, 3); LLVMAddIncoming(v[a[0]], &v[a[1]], &blocks[a[2]], 1); break;
        case 'R': a = take(&r, 1); LLVMBuildRet(b, v[a[0]]); break;
        default: fail("unknown command");
        }
    }
    LLVMDIBuilderFinalize(di);
    LLVMDisposeDIBuilder(di);
    LLVMDisposeBuilder(b);
    return m;
}

static LLVMModuleRef parse(LLVMContextRef context, LLVMMemoryBufferRef buffer) {
    LLVMModuleRef module;
    char *error = NULL;
    if (LLVMParseIRInContext2(context, buffer, &module, &error)) fail(error);
    return module;
}

static void verify(LLVMModuleRef m) {
    char *error = NULL;
    if (LLVMVerifyModule(m, LLVMReturnStatusAction, &error)) fail(error);
    LLVMDisposeMessage(error);
}

static double elapsed_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1e6 + ts.tv_nsec / 1e3;
}

int main(int argc, char **argv) {
    if (argc != 4) fail("usage: sink ops|text TRIPLE dump|bench|O0|O2");
    LLVMInitializeAllTargetInfos();
    LLVMInitializeAllTargets();
    LLVMInitializeAllTargetMCs();
    LLVMInitializeAllAsmPrinters();
    char *error = NULL;
    LLVMTargetRef target;
    if (LLVMGetTargetFromTriple(argv[2], &target, &error)) fail(error);
    LLVMTargetMachineRef tm = LLVMCreateTargetMachine(target, argv[2], "generic", "",
        LLVMCodeGenLevelDefault, LLVMRelocDefault, LLVMCodeModelDefault);
    if (!tm) fail("cannot create target machine");
    LLVMTargetDataRef layout = LLVMCreateTargetDataLayout(tm);
    LLVMMemoryBufferRef buffer;
    if (LLVMCreateMemoryBufferWithSTDIN(&buffer, &error)) fail(error);
    int bench = !strcmp(argv[3], "bench");
    for (int i = 0; i < (bench ? 55 : 1); i++) {
        double start = elapsed_us();
        LLVMContextRef context = LLVMContextCreate();
        LLVMModuleRef m = !strcmp(argv[1], "ops") ? replay(context, buffer) : parse(context, buffer);
        LLVMSetModuleIdentifier(m, "sink.titan", 10);
        LLVMSetTarget(m, argv[2]);
        LLVMSetModuleDataLayout(m, layout);
        verify(m);
        double built = elapsed_us();
        if (bench) {
            if (i >= 5) printf("%.3f\n", built - start);
        } else if (!strcmp(argv[3], "dump")) {
            char *ir = LLVMPrintModuleToString(m);
            fputs(ir, stdout);
            LLVMDisposeMessage(ir);
        } else {
            LLVMPassBuilderOptionsRef options = LLVMCreatePassBuilderOptions();
            const char *pipeline = !strcmp(argv[3], "O0") ? "default<O0>" : "default<O2>";
            LLVMErrorRef err = LLVMRunPasses(m, pipeline, tm, options);
            if (err) fail(LLVMGetErrorMessage(err));
            LLVMDisposePassBuilderOptions(options);
            verify(m);
            LLVMMemoryBufferRef object;
            if (LLVMTargetMachineEmitToMemoryBuffer(tm, m, LLVMObjectFile, &error, &object)) fail(error);
            size_t size = LLVMGetBufferSize(object);
            if (fwrite(LLVMGetBufferStart(object), 1, size, stdout) != size) fail("write failed");
            LLVMDisposeMemoryBuffer(object);
        }
        LLVMDisposeModule(m);
        LLVMContextDispose(context);
    }
    LLVMDisposeMemoryBuffer(buffer);
    LLVMDisposeTargetData(layout);
    LLVMDisposeTargetMachine(tm);
    return fflush(stdout) != 0;
}
