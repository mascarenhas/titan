#include "clang.h"
#include <llvm-c/Analysis.h>
#include <llvm-c/Core.h>
#include <llvm-c/Target.h>
#include <llvm-c/TargetMachine.h>
#include <llvm-c/Transforms/PassBuilder.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

/* Three pre-promotion typedefs from adapter.h. Extra operands may also be
 * unnamed types, which use the same recursive encodings as function inputs. */
static const uint8_t extras[] = {
    0, 3, 0, 0, 0,
    8, 5, 0, 0, 0, 'S','m','a','l','l',
    8, 4, 0, 0, 0, 'R','e','a','l',
    8, 6, 0, 0, 0, 'P','a','c','k','e','d'
};
/* int f() has no fixed parameters. Check that Sema, rather than the
 * bridge, promotes signed char and float from the caller's snapshots. */
static const uint8_t unprototyped[] = {
    1, 0, 1, 2, 3, 32, 0, 0, 0, 1, 0, 0, 0, 0, 2, 0, 0, 0,
    8, 5, 0, 0, 0, 'S','m','a','l','l', 8, 4, 0, 0, 0, 'R','e','a','l',
};
static const uint8_t unary[] = {
    1, 0, 0, 2, 3, 32, 0, 0, 0, 1, 1, 0, 0, 0, 2, 3, 32, 0, 0, 0, 1, 0, 0, 0, 0
};
/* int(const char *) -- char is not signed or unsigned char. */
static uint8_t text_signature[] = {
    1, 0, 0, 2, 3, 32, 0, 0, 0, 1, 1, 0, 0, 0, 4, 5, 1, 0, 10, 1, 0, 0, 0, 0
};
static const uint8_t bytes_signature[] = {
    1, 0, 0, 2, 3, 32, 0, 0, 0, 1, 1, 0, 0, 0, 4, 5, 1, 0, 2, 1, 8, 0, 0, 0, 1, 0, 0, 0, 0
};
static uint8_t literal_address[] = {0, 1,0,0,0, 4,6,3,0,0,0, 10,1};
static const uint8_t abort_signature[] = {1, 0,0,0, 1,0,0,0, 2,3,32,0,0,0,1, 0,0,0,0};
static const uint8_t scalar[] = {0, 1,0,0,0, 2,3,32,0,0,0,1};
static const uint8_t address[] = {0, 1,0,0,0, 4, 2,3,32,0,0,0,1};
static const titan_clang_adapter adapters[] = {
    {TITAN_CLANG_FORWARD, "combine", "call_pair", NULL, 0},
    {TITAN_CLANG_INDIRECT, "Transform", "call_indirect", NULL, 0},
    {TITAN_CLANG_FORWARD, "change", "call_packed", NULL, 0},
    {TITAN_CLANG_FORWARD, "rotate", "call_large", NULL, 0},
    {TITAN_CLANG_FORWARD, "promoted", "call_variadic", extras, COUNT(extras)},
    {TITAN_CLANG_FORWARD, "legacy", "call_legacy", unprototyped, COUNT(unprototyped)},
    {TITAN_CLANG_PLACE, "MARK", "get_mark", literal_address, COUNT(literal_address)},
    {TITAN_CLANG_FORWARD, "escape", "call_escape", abort_signature, COUNT(abort_signature)},
    {TITAN_CLANG_FORWARD, "write_then_jump", "call_jump", NULL, 0},
    {TITAN_CLANG_FORWARD, "next_count", "count_a", NULL, 0},
    {TITAN_CLANG_FORWARD, "next_count", "count_b", NULL, 0},
    {TITAN_CLANG_DESIGNATOR, "ALIAS_COUNT", "count_c", NULL, 0},
    {TITAN_CLANG_READ, "TEST_CELL", "read_cell", scalar, COUNT(scalar)},
    {TITAN_CLANG_PLACE, "TEST_CELL", "get_cell", address, COUNT(address)},
    {TITAN_CLANG_READ, "TEST_VALUE", "read_value", scalar, COUNT(scalar)},
    {TITAN_CLANG_REVERSE, "callback", "raw_pair", NULL, 0},
    {TITAN_CLANG_REVERSE, "packed_callback", "raw_packed", NULL, 0},
    {TITAN_CLANG_REVERSE, "invert", "raw_invert", NULL, 0},
    {TITAN_CLANG_REVERSE, "notify", "raw_notify", NULL, 0},
    {TITAN_CLANG_FORWARD, "callback_address", "get_callback", NULL, 0},
    {TITAN_CLANG_INDIRECT, "", "anonymous_pointer", unary, COUNT(unary)},
    {TITAN_CLANG_REVERSE, "fresh_entry", "raw_fresh", unary, COUNT(unary)},
    {TITAN_CLANG_FORWARD, "take_str", "call_text", text_signature, COUNT(text_signature)},
};

static void fail(const char *why) {
    fprintf(stderr, "%s\n", why ? why : "LLVM failure");
    exit(1);
}

static void verify(LLVMModuleRef module) {
    char *message = NULL;
    if (LLVMVerifyModule(module, LLVMReturnStatusAction, &message)) fail(message);
    LLVMDisposeMessage(message);
}

/* Supply a raw implementation directly in the job before asking Clang for
 * the canonical entry. Only the signed-char C ABI belongs to Clang. */
static void raw_invert(LLVMModuleRef module) {
    LLVMContextRef ctx = LLVMGetModuleContext(module);
    LLVMTypeRef ptr = LLVMPointerTypeInContext(ctx, 0), args[] = {ptr, ptr};
    LLVMTypeRef type = LLVMFunctionType(LLVMVoidTypeInContext(ctx), args, 2, 0);
    LLVMValueRef fn = LLVMAddFunction(module, "raw_invert", type);
    LLVMBuilderRef b = LLVMCreateBuilderInContext(ctx);
    LLVMPositionBuilderAtEnd(b, LLVMAppendBasicBlockInContext(ctx, fn, "entry"));
    LLVMValueRef n = LLVMBuildLoad2(b, LLVMInt8TypeInContext(ctx), LLVMGetParam(fn, 1), "n");
    LLVMBuildStore(b, LLVMBuildNeg(b, n, "neg"), LLVMGetParam(fn, 0));
    LLVMBuildRetVoid(b);
    LLVMDisposeBuilder(b);
}

static void reject(titan_clang_request request, titan_clang_adapter bad, const char *part) {
    request.adapters = &bad;
    request.adapter_count = 1;
    titan_clang_result result;
    if (!titan_clang_run(&request, &result) || !result.error || !strstr(result.error, part))
        fail(result.error ? result.error : "accepted invalid adapter request");
    titan_clang_dispose(&result);
}

int main(int argc, char **argv) {
    if (argc < 6) return 2;
    const char *triple = argv[2];
    int optimized = !strcmp(argv[3], "O2");
    LLVMInitializeAllTargetInfos();
    LLVMInitializeAllTargets();
    LLVMInitializeAllTargetMCs();
    LLVMInitializeAllAsmPrinters();
    char *error = NULL;
    LLVMTargetRef target;
    if (LLVMGetTargetFromTriple(triple, &target, &error)) fail(error);
    const char *features = !strncmp(triple, "wasm", 4) ? "+exception-handling" : "";
    LLVMRelocMode reloc = strstr(triple, "linux") ? LLVMRelocPIC : LLVMRelocDefault;
    LLVMTargetMachineRef tm = LLVMCreateTargetMachine(target, triple, "generic", features,
        optimized ? LLVMCodeGenLevelDefault : LLVMCodeGenLevelNone, reloc, LLVMCodeModelDefault);
    if (!tm) fail("cannot create target machine");
    LLVMTargetDataRef layout = LLVMCreateTargetDataLayout(tm);
    LLVMContextRef ctx = LLVMContextCreate();
    LLVMModuleRef module = LLVMModuleCreateWithNameInContext("abi", ctx);
    LLVMSetTarget(module, triple);
    LLVMSetModuleDataLayout(module, layout);
    raw_invert(module);
    static const char source[] = "#include <adapter.h>\nextern int legacy();\n#define MARK \"ok\"\n"
                                 "extern void escape(int) __attribute__((noreturn));\n";
    titan_clang_request request = {
        .driver = argv[1], .triple = triple, .filename = "adapters.c",
        .source = source, .source_length = sizeof(source) - 1,
        .args = (const char *const *)(argv + 6), .arg_count = (size_t)argc - 6,
        .adapters = adapters, .adapter_count = COUNT(adapters), .destination = module,
    };
    reject(request, (titan_clang_adapter){TITAN_CLANG_FORWARD, "combine", "extra", extras, COUNT(extras)},
           "nonvariadic prototype");
    reject(request, (titan_clang_adapter){TITAN_CLANG_REVERSE, "promoted", "inverse", NULL, 0},
           "nonvariadic C entry");
    reject(request, (titan_clang_adapter){TITAN_CLANG_FORWARD, "missing", "bad", NULL, 0},
           "expected a C function prototype");
    reject(request, (titan_clang_adapter){TITAN_CLANG_FORWARD, "combine", "callback", NULL, 0},
           "occupied adapter name");
    reject(request, (titan_clang_adapter){TITAN_CLANG_INDIRECT, "", "truncated", unary, COUNT(unary) - 1},
           "invalid C adapter signature");
    reject(request, (titan_clang_adapter){TITAN_CLANG_FORWARD, "combine", "wrong", unary, COUNT(unary)},
           "does not match checked signature");
    reject(request, (titan_clang_adapter){TITAN_CLANG_PLACE, "TEST_VALUE", "bad_place", address, COUNT(address)},
           "expected a writable addressable C lvalue");
    reject(request, (titan_clang_adapter){TITAN_CLANG_READ, "TEST_CELL", "bad_type", address, COUNT(address)},
           "does not match checked access");
    reject(request, (titan_clang_adapter){TITAN_CLANG_READ, "TEST_CELL;", "bad_name", scalar, COUNT(scalar)},
           "invalid C operand name");
    uint8_t variant[COUNT(bytes_signature)];
    memcpy(variant, bytes_signature, sizeof(variant));
    for (int sign = 0; sign <= 1; ++sign) {
        variant[24] = (uint8_t)sign;
        reject(request, (titan_clang_adapter){TITAN_CLANG_FORWARD, "take_str", "wrong", variant, COUNT(variant)},
               "does not match checked signature");
    }
    text_signature[19] = strcmp(argv[3], "O0") == 0;
    literal_address[COUNT(literal_address) - 1] = text_signature[19];
    text_signature[19] ^= 1;
    reject(request, (titan_clang_adapter){TITAN_CLANG_FORWARD, "take_str", "wrong", text_signature, COUNT(text_signature)},
           "invalid C adapter signature");
    text_signature[19] ^= 1;
    titan_clang_result result;
    if (titan_clang_run(&request, &result)) fail(result.error);
    titan_clang_dispose(&result);
    verify(module);
    if (LLVMPrintModuleToFile(module, argv[4], &error)) fail(error);
    LLVMPassBuilderOptionsRef options = LLVMCreatePassBuilderOptions();
    LLVMErrorRef err = LLVMRunPasses(module, optimized ? "default<O2>" : "default<O0>", tm, options);
    if (err) fail(LLVMGetErrorMessage(err));
    verify(module);
    if (LLVMTargetMachineEmitToFile(tm, module, argv[5], LLVMObjectFile, &error)) fail(error);
    LLVMDisposePassBuilderOptions(options);
    LLVMDisposeModule(module);
    LLVMContextDispose(ctx);
    LLVMDisposeTargetData(layout);
    LLVMDisposeTargetMachine(tm);
    return 0;
}
