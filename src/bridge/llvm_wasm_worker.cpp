/* Offline WebAssembly reactor worker for the Titan 0.7 browser playground.
 *
 * Reuses src/bridge/llvm.c and src/bridge/llvm_replay.c compiled with
 * -DTITAN_LLVM_WASM_ONLY (WebAssembly backend only, zero Clang, zero textual
 * LLVM IR parser) alongside lld::wasm::link inside one WASI preview1 reactor.
 */
#include "llvm.h"
#include "lld/Common/Driver.h"
#include "llvm/ADT/ArrayRef.h"
#include "llvm/Support/raw_ostream.h"
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

LLD_HAS_DRIVER(wasm)

namespace {

titan_llvm_result g_emit_result = {};
std::string g_link_error;
int g_link_can_run_again = 1;

} // namespace

extern "C" {

int titan_wasm_emit(const char *triple, const char *cpu, const char *features,
                    const char *data_layout, int optimized,
                    const void *commands, size_t length) {
    titan_llvm_dispose(&g_emit_result);
    if (!triple || !cpu || !features || !data_layout) {
        g_emit_result.error = "missing target specification string";
        g_emit_result.error_length = 35;
        return 1;
    }
    titan_llvm_target target = {};
    target.triple = triple;
    target.cpu = cpu;
    target.features = features;
    target.data_layout = data_layout;
    target.optimized = optimized ? 1 : 0;
    target.emit_ir = 0;
    target.adapters = nullptr;
    return titan_llvm_emit(&target, commands, length, &g_emit_result);
}

const void *titan_wasm_emit_data(void) { return g_emit_result.object; }
size_t titan_wasm_emit_size(void) { return g_emit_result.object_length; }
const char *titan_wasm_emit_error(void) { return g_emit_result.error; }
size_t titan_wasm_emit_error_size(void) { return g_emit_result.error_length; }
void titan_wasm_emit_clear(void) { titan_llvm_dispose(&g_emit_result); }

int titan_wasm_link(int argc, const char *const *argv) {
    g_link_error.clear();
    g_link_can_run_again = 1;
    if (argc <= 0 || !argv) {
        g_link_error = "missing wasm-ld argument list";
        return 1;
    }
    std::vector<const char *> args;
    args.reserve(static_cast<size_t>(argc));
    for (int i = 0; i < argc; ++i) {
        if (!argv[i]) {
            g_link_error = "null wasm-ld argument";
            return 1;
        }
        args.push_back(argv[i]);
    }
    std::string out_buf;
    std::string err_buf;
    llvm::raw_string_ostream out_stream(out_buf);
    llvm::raw_string_ostream err_stream(err_buf);
    const lld::DriverDef drivers[] = {{lld::Wasm, &lld::wasm::link}};
    const lld::Result result = lld::lldMain(args, out_stream, err_stream, drivers);
    out_stream.flush();
    err_stream.flush();
    g_link_can_run_again = result.canRunAgain ? 1 : 0;
    if (!err_buf.empty()) {
        g_link_error = std::move(err_buf);
    } else if (!out_buf.empty() && result.retCode != 0) {
        g_link_error = std::move(out_buf);
    }
    if (!result.canRunAgain && result.retCode == 0) {
        if (g_link_error.empty()) g_link_error = "lld reactor state requires re-instantiation";
        return -1;
    }
    return result.retCode;
}

const char *titan_wasm_link_error(void) { return g_link_error.c_str(); }
size_t titan_wasm_link_error_size(void) { return g_link_error.size(); }
int titan_wasm_link_can_run_again(void) { return g_link_can_run_again; }
void titan_wasm_link_clear(void) { g_link_error.clear(); }

} // extern "C"
