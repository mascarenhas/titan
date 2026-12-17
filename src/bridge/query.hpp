#ifndef TITAN_BRIDGE_QUERY_HPP
#define TITAN_BRIDGE_QUERY_HPP

#include "clang.h"
#include <llvm/Support/VirtualFileSystem.h>
#include <array>
#include <string>
#include <unordered_map>
#include <vector>

namespace clang { class CompilerInstance; }

namespace titan_bridge {
// Lives for one tooling invocation. Only the detached byte string crosses the
// C boundary. File names in observations are private build inputs.
struct Observation {
    std::string candidate;
    std::string resolved;
    std::array<uint8_t, 32> digest;
};

struct QueryState {
    static constexpr size_t limit = 16 * 1024 * 1024;
    std::vector<Observation> observations;
    std::unordered_map<size_t, std::string> incomplete_probes;
    std::string bytes;

    llvm::IntrusiveRefCntPtr<llvm::vfs::FileSystem> watch(
        llvm::IntrusiveRefCntPtr<llvm::vfs::FileSystem> base, const titan_clang_request &request);
    void enter(clang::CompilerInstance &ci);
    bool answer(clang::CompilerInstance &ci, const titan_clang_request &request,
                titan_clang_result &out, std::string &error);
};
}
#endif
