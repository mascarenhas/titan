#include "llvm_internal.h"
#include "llvm_ops.h"
#ifndef TITAN_LLVM_WASM_ONLY
#include "clang.h"
#endif
#include <llvm-c/Analysis.h>
#include <llvm-c/Error.h>
#include <llvm-c/Target.h>
#include <llvm-c/TargetMachine.h>
#include <llvm-c/Transforms/PassBuilder.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

struct titan_llvm_storage {
    LLVMMemoryBufferRef object;
    char *ir;
    char *error;
};

static void initialize_targets(void) {
    static atomic_uint ready;
    if (atomic_load_explicit(&ready, memory_order_acquire) == 2) return;
    unsigned idle = 0;
    if (atomic_compare_exchange_strong(&ready, &idle, 1)) {
#define INIT(T) LLVMInitialize##T##TargetInfo(); LLVMInitialize##T##Target(); \
                LLVMInitialize##T##TargetMC(); LLVMInitialize##T##AsmPrinter()
#ifndef TITAN_LLVM_WASM_ONLY
        INIT(X86);
        INIT(AArch64);
#endif
        INIT(WebAssembly);
#undef INIT
        atomic_store_explicit(&ready, 2, memory_order_release);
    } else {
        while (atomic_load_explicit(&ready, memory_order_acquire) != 2) {}
    }
}

static char *verify(LLVMModuleRef module) {
    char *message = NULL;
    if (LLVMVerifyModule(module, LLVMReturnStatusAction, &message)) return message;
    LLVMDisposeMessage(message);
    return NULL;
}

static char *build(LLVMModuleRef module, LLVMTargetMachineRef machine,
                   const titan_llvm_target *target, const void *commands, size_t length,
                   struct titan_llvm_storage *storage) {
    LLVMTargetDataRef data = LLVMCreateTargetDataLayout(machine);
    char *layout = LLVMCopyStringRepOfTargetData(data);
    int matches = !strcmp(layout, target->data_layout);
    LLVMDisposeMessage(layout);
    LLVMSetModuleDataLayout(module, data);
    LLVMDisposeTargetData(data);
    if (!matches) return LLVMCreateMessage("LLVM data layout differs from the selected target");
    LLVMSetTarget(module, target->triple);
    LLVMValueRef *relocations = NULL;
    const char *issue = titan_llvm_replay(module, commands, length, target, &relocations);
    char *message = issue ? LLVMCreateMessage(issue) : verify(module);
    if (!message && target->adapters) {
#ifdef TITAN_LLVM_WASM_ONLY
        message = LLVMCreateMessage("Clang adapters unavailable in the offline worker");
#else
        titan_clang_request adapters = *target->adapters;
        adapters.destination = module;
        titan_clang_result result;
        if (titan_clang_run(&adapters, &result)) message = LLVMCreateMessage(result.error);
        titan_clang_dispose(&result);
        // Only Clang knows the calling convention of a by-value C function.
        // The descriptor uses its opaque address, never a guessed prototype.
        for (size_t i = 0; !message && relocations && i < adapters.adapter_count; ++i) {
            LLVMValueRef site = relocations[i];
            if (!site) continue;
            LLVMValueRef fn = LLVMGetNamedFunction(module, adapters.adapters[i].declaration);
            if (!fn || LLVMIsDeclaration(fn) || LLVMGetLinkage(fn) != LLVMExternalLinkage ||
                LLVMGetVisibility(fn) == LLVMHiddenVisibility || LLVMTypeOf(fn) != LLVMTypeOf(site)) {
                message = LLVMCreateMessage("unresolved public Clang entry address");
                break;
            }
            LLVMReplaceAllUsesWith(site, fn);
            LLVMDeleteGlobal(site);
        }
        if (!message) message = verify(module);
#endif
    }
    free(relocations);
    if (message) return message;
    LLVMPassBuilderOptionsRef options = LLVMCreatePassBuilderOptions();
    LLVMErrorRef error = LLVMRunPasses(module, target->optimized ? "default<O2>" : "default<O0>",
                                       machine, options);
    LLVMDisposePassBuilderOptions(options);
    if (error) {
        char *description = LLVMGetErrorMessage(error);
        message = LLVMCreateMessage(description);
        LLVMDisposeErrorMessage(description);
        return message;
    }
    message = verify(module);
    if (message) return message;
    if (target->emit_ir) storage->ir = LLVMPrintModuleToString(module);
    if (LLVMTargetMachineEmitToMemoryBuffer(machine, module, LLVMObjectFile, &message, &storage->object))
        return message;
    return NULL;
}

int titan_llvm_emit(const titan_llvm_target *target, const void *commands,
                    size_t length, titan_llvm_result *out) {
    *out = (titan_llvm_result){0};
    struct titan_llvm_storage *storage = calloc(1, sizeof(*storage));
    if (!storage) {
        out->error = "cannot allocate LLVM result";
        out->error_length = strlen(out->error);
        return 1;
    }
    out->storage = storage;
    if (!commands || length > TITAN_LLVM_LIMIT) {
        storage->error = LLVMCreateMessage("invalid LLVM command buffer");
        goto finish;
    }
    initialize_targets();
    LLVMTargetRef backend;
    if (LLVMGetTargetFromTriple(target->triple, &backend, &storage->error)) goto finish;
    LLVMRelocMode relocation = strstr(target->triple, "-linux-") ? LLVMRelocPIC : LLVMRelocDefault;
    LLVMTargetMachineRef machine = LLVMCreateTargetMachine(backend, target->triple, target->cpu,
        target->features, target->optimized ? LLVMCodeGenLevelDefault : LLVMCodeGenLevelNone,
        relocation, LLVMCodeModelDefault);
    if (!machine) {
        storage->error = LLVMCreateMessage("unable to create LLVM target machine");
        goto finish;
    }
    LLVMContextRef context = LLVMContextCreate();
    LLVMModuleRef module = LLVMModuleCreateWithNameInContext("", context);
    storage->error = build(module, machine, target, commands, length, storage);
    LLVMDisposeModule(module);
    LLVMContextDispose(context);
    LLVMDisposeTargetMachine(machine);
finish:
    if (storage->error) {
        out->error = storage->error;
        out->error_length = strlen(storage->error);
        return 1;
    }
    out->object = LLVMGetBufferStart(storage->object);
    out->object_length = LLVMGetBufferSize(storage->object);
    if (storage->ir) {
        out->ir_text = storage->ir;
        out->ir_length = strlen(storage->ir);
    }
    return 0;
}

void titan_llvm_dispose(titan_llvm_result *out) {
    struct titan_llvm_storage *storage = out->storage;
    if (storage) {
        if (storage->object) LLVMDisposeMemoryBuffer(storage->object);
        if (storage->ir) LLVMDisposeMessage(storage->ir);
        if (storage->error) LLVMDisposeMessage(storage->error);
        free(storage);
    }
    *out = (titan_llvm_result){0};
}
