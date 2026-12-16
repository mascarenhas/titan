// One stdin frame and one stdout frame per process. Errors in a C declaration
// are ordinary replies; broken transport and malformed input exit nonzero.
#include "clang.h"
#include <llvm/Support/Endian.h>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {
constexpr size_t limit = 16 * 1024 * 1024;
constexpr size_t header = 4 + 4 + 32; // magic/version, request ID, pack key

struct Reader {
    const char *at, *end;
    const char *take(size_t size) {
        if (size > static_cast<size_t>(end - at)) throw "truncated Clang job";
        const char *data = at;
        at += size;
        return data;
    }
    uint32_t number() { return llvm::support::endian::read32le(take(4)); }
    uint32_t count() {
        uint32_t n = number();
        if (n > 65535 || n > static_cast<size_t>(end - at) / 4) throw "invalid Clang job count";
        return n;
    }
    std::string text() {
        uint32_t n = number();
        const char *data = take(n);
        if (std::memchr(data, 0, n)) throw "embedded NUL in Clang job";
        return {data, n};
    }
};

void write(const char *data, size_t length) {
    if (std::fwrite(data, 1, length, stdout) != length) throw "cannot write Clang reply";
}

void number(uint32_t value) {
    char bytes[4];
    llvm::support::endian::write32le(bytes, value);
    write(bytes, 4);
}

int query() {
    char prefix[4];
    if (std::fread(prefix, 1, 4, stdin) != 4) throw "missing Clang frame";
    size_t n = llvm::support::endian::read32le(prefix);
    if (n < header || n > limit) throw "invalid Clang frame length";
    std::string frame(n, '\0');
    if (std::fread(frame.data(), 1, n, stdin) != n || std::fgetc(stdin) != EOF || std::ferror(stdin))
        throw "partial or trailing Clang frame";
    Reader r{frame.data(), frame.data() + n};
    const char *identity = r.take(header);
    if (std::memcmp(identity, "TCQ\5", 4)) throw "unsupported Clang frame version";
    auto driver = r.text(), triple = r.text(), layout = r.text(), filename = r.text(), source = r.text();
    std::vector<std::string> flags(r.count());
    std::vector<const char *> args;
    for (auto &flag : flags) {
        flag = r.text();
        args.push_back(flag.c_str());
    }
    std::vector<std::string> roots(r.count());
    std::vector<const char *> paths;
    for (auto &root : roots) {
        root = r.text();
        paths.push_back(root.c_str());
    }
    std::vector<std::string> names(r.count());
    std::vector<titan_clang_question> questions;
    for (auto &name : names) {
        unsigned space = *r.take(1);
        if (space > TITAN_CLANG_VALUE_NAME) throw "invalid C namespace";
        name = r.text();
        questions.push_back({name.c_str(), static_cast<titan_clang_namespace>(space)});
    }
    if (r.at != r.end) throw "trailing Clang job data";
    titan_clang_request request{};
    request.driver = driver.c_str();
    request.triple = triple.c_str();
    request.filename = filename.c_str();
    request.source = source.data();
    request.source_length = source.size();
    request.args = args.data();
    request.arg_count = args.size();
    const titan_clang_batch batch{paths.data(), paths.size(), questions.data(), questions.size()};
    request.batch = &batch;
    titan_clang_result result;
    const int failed = titan_clang_run(&request, &result);
    struct Cleanup {
        titan_clang_result *result;
        ~Cleanup() { titan_clang_dispose(result); }
    } cleanup{&result};
    const char *error = failed ? result.error : nullptr;
    if (!error && (triple != result.triple || layout != result.data_layout))
        error = "Clang target or data layout differs from the selected pack";
    const size_t length = error ? 8 + std::strlen(error) : result.answer_length;
    if (length > limit - header - 1) throw "Clang reply exceeds budget";
    number(header + 1 + length);
    write(identity, header);
    if (error) {
        write("\1", 1);
        number(result.failed_question);
        number(length - 8);
        write(error, length - 8);
    } else {
        write("\0", 1);
        write(result.answer, length);
    }
    return std::fflush(stdout) != 0;
}
} // namespace

int main() {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    try { return query(); }
    catch (const char *why) { std::fprintf(stderr, "%s\n", why); }
    catch (const std::exception &e) { std::fprintf(stderr, "%s\n", e.what()); }
    return 2;
}
