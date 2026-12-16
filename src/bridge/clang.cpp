#include "clang.h"
#include <clang/AST/ASTContext.h>
#include <clang/AST/Decl.h>
#include <clang/AST/RecordLayout.h>
#include <clang/Basic/FileManager.h>
#include <clang/Basic/SourceManager.h>
#include <clang/Basic/TargetInfo.h>
#include <clang/Frontend/CompilerInstance.h>
#include <clang/Tooling/Tooling.h>
#include <llvm/Support/MemoryBuffer.h>
#include <llvm/Support/StringSaver.h>
#include <llvm/Support/VirtualFileSystem.h>
#include <memory>
#include <string>
#include <vector>

using namespace clang;

struct titan_clang_storage {
    llvm::BumpPtrAllocator arena;
    llvm::StringSaver strings{arena};
    std::string error;

    template<class T> T *array(size_t count) {
        if (!count) return nullptr;
        T *items = arena.Allocate<T>(count);
        std::uninitialized_value_construct_n(items, count);
        return items;
    }
};

namespace {
class Diagnostics final : public DiagnosticConsumer {
    std::string &error;
public:
    explicit Diagnostics(std::string &error) : error(error) {}

    void HandleDiagnostic(DiagnosticsEngine::Level level, const Diagnostic &info) override {
        DiagnosticConsumer::HandleDiagnostic(level, info);
        if (level < DiagnosticsEngine::Error || !error.empty()) return;
        if (info.hasSourceManager()) {
            auto loc = info.getSourceManager().getPresumedLoc(info.getLocation());
            if (loc.isValid()) {
                error = std::string(loc.getFilename()) + ":" + std::to_string(loc.getLine())
                      + ":" + std::to_string(loc.getColumn()) + ": ";
            }
        }
        llvm::SmallString<128> message;
        info.FormatDiagnostic(message);
        error.append(message.data(), message.size());
    }
};

QualType namedType(ASTContext &ctx, llvm::StringRef name) {
    QualType tag;
    for (auto *decl : ctx.getTranslationUnitDecl()->lookup(&ctx.Idents.get(name))) {
        if (auto *alias = llvm::dyn_cast<TypedefNameDecl>(decl))
            return ctx.getTypedefType(ElaboratedTypeKeyword::None, {}, alias);
        if (auto *record = llvm::dyn_cast<RecordDecl>(decl)) tag = ctx.getCanonicalTagType(record);
    }
    return tag;
}

titan_clang_sign signedness(QualType type) {
    if (type->isSignedIntegerOrEnumerationType()) return TITAN_CLANG_SIGNED;
    if (type->isUnsignedIntegerOrEnumerationType()) return TITAN_CLANG_UNSIGNED;
    return TITAN_CLANG_NON_INTEGER;
}

void describe(ASTContext &ctx, QualType type, titan_clang_layout &out,
              titan_clang_storage &storage) {
    out.size_bits = ctx.getTypeSize(type);
    out.alignment_bits = ctx.getTypeAlign(type);
    out.signedness = signedness(type);
    auto *record = type->getAsRecordDecl();
    if (!record) return;
    record = record->getDefinition();
    const auto &layout = ctx.getASTRecordLayout(record);
    auto *fields = storage.array<titan_clang_field>(layout.getFieldCount());
    out.fields = fields;
    out.field_count = layout.getFieldCount();
    for (auto *field : record->fields()) {
        auto &item = fields[field->getFieldIndex()];
        auto fieldType = field->getType();
        item.name = storage.strings.save(field->getName()).data();
        item.offset_bits = layout.getFieldOffset(field->getFieldIndex());
        item.signedness = signedness(fieldType);
        item.is_bit_field = field->isBitField();
        item.is_flexible = fieldType->isIncompleteArrayType();
        if (item.is_bit_field) item.width_bits = field->getBitWidthValue();
        else {
            if (!item.is_flexible) item.width_bits = ctx.getTypeSize(fieldType);
            item.alignment_bits = ctx.getDeclAlign(field, true).getQuantity() * ctx.getCharWidth();
        }
    }
}

class Consumer final : public ASTConsumer {
    const titan_clang_request &request;
    titan_clang_result &out;
public:
    Consumer(const titan_clang_request &request, titan_clang_result &out)
        : request(request), out(out) {}

    void HandleTranslationUnit(ASTContext &ctx) override {
        if (ctx.getDiagnostics().hasErrorOccurred()) return;
        auto &storage = *out.storage;
        const auto &target = ctx.getTargetInfo();
        const auto &triple = target.getTriple();
        out.triple = storage.strings.save(triple.str()).data();
        out.data_layout = storage.strings.save(target.getDataLayoutString()).data();
        out.object_format = storage.strings.save(
            llvm::Triple::getObjectFormatTypeName(triple.getObjectFormat())).data();
        out.pointer_bits = target.getPointerWidth(LangAS::Default);
        out.long_bits = target.getLongWidth();
        out.little_endian = !target.isBigEndian();
        auto *layouts = storage.array<titan_clang_layout>(request.type_count);
        for (size_t i = 0; i < request.type_count; i++) {
            auto type = namedType(ctx, request.types[i]);
            if (type.isNull() || type->isIncompleteType() || !type->isObjectType()) {
                storage.error = std::string("expected a complete C object type: ") + request.types[i];
                return;
            }
            layouts[i].name = storage.strings.save(request.types[i]).data();
            describe(ctx, type, layouts[i], storage);
        }
        out.types = layouts;
        out.type_count = request.type_count;
    }
};

class Action final : public ASTFrontendAction {
    const titan_clang_request &request;
    titan_clang_result &out;
public:
    Action(const titan_clang_request &request, titan_clang_result &out)
        : request(request), out(out) {}

    std::unique_ptr<ASTConsumer> CreateASTConsumer(CompilerInstance &, llvm::StringRef) override {
        return std::make_unique<Consumer>(request, out);
    }
};

bool run(const titan_clang_request &request, titan_clang_result &out) {
    auto fs = llvm::makeIntrusiveRefCnt<llvm::vfs::OverlayFileSystem>(llvm::vfs::getRealFileSystem());
    auto input = llvm::makeIntrusiveRefCnt<llvm::vfs::InMemoryFileSystem>();
    fs->pushOverlay(input); // Set the overlay's working directory before mapping relative paths.
    auto source = llvm::StringRef(request.source, request.source_length);
    input->addFile(request.filename, 0, llvm::MemoryBuffer::getMemBufferCopy(source, request.filename));
    auto files = llvm::makeIntrusiveRefCnt<FileManager>(FileSystemOptions{}, fs);
    std::vector<std::string> args{request.driver, "-fsyntax-only", "-fno-caret-diagnostics",
                                  "-x", "c", "-std=c99", "-target", request.triple};
    for (size_t i = 0; i < request.arg_count; i++) args.emplace_back(request.args[i]);
    args.emplace_back(request.filename);
    Diagnostics diagnostics(out.storage->error);
    tooling::ToolInvocation invocation(std::move(args), std::make_unique<Action>(request, out), files.get());
    invocation.setDiagnosticConsumer(&diagnostics);
    return invocation.run() && out.data_layout && out.storage->error.empty();
}
} // namespace

extern "C" int titan_clang_run(const titan_clang_request *request, titan_clang_result *out) {
    *out = {};
    try {
        out->storage = new titan_clang_storage;
        if (run(*request, *out)) return 0;
        out->error = out->storage->error.empty() ? "Clang invocation failed" : out->storage->error.c_str();
    } catch (const std::bad_alloc &) {
        out->error = "out of memory in Clang bridge";
    } catch (...) {
        out->error = "unexpected C++ exception in Clang bridge";
    }
    return 1;
}

extern "C" void titan_clang_dispose(titan_clang_result *out) {
    delete out->storage;
    *out = {};
}
