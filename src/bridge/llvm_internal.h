#ifndef TITAN_LLVM_INTERNAL_H
#define TITAN_LLVM_INTERNAL_H

#include "llvm.h"
#include <llvm-c/Core.h>

/* Build into a fresh target-bound module. Any failure poisons the job. */
const char *titan_llvm_replay(LLVMModuleRef module, const void *commands,
                              size_t length, const titan_llvm_target *target,
                              LLVMValueRef **relocations);
#endif
