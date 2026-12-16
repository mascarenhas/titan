#include "query.hpp"
#include <clang/AST/ASTContext.h>
#include <clang/AST/Decl.h>
#include <clang/AST/RecordLayout.h>
#include <clang/Basic/SourceManager.h>
#include <clang/Frontend/CompilerInstance.h>
#include <clang/Lex/PPCallbacks.h>
#include <clang/Lex/Preprocessor.h>
#include <llvm/ADT/DenseMap.h>
#include <llvm/ADT/DenseSet.h>
#include <llvm/ADT/StringSet.h>
#include <llvm/Support/Endian.h>
#include <llvm/Support/Path.h>
#include <llvm/Support/SHA256.h>

using namespace clang;
using namespace titan_bridge;

namespace {
// A successful inclusion alone cannot certify the search: an absent earlier
// candidate may appear later. Observe actual Clang filesystem probes instead
// of reconstructing an include search from #include spellings.
// Keep VFS observations under their original candidate spelling. Declaration
// identity, unlike a search certificate, cannot contain '.' or '..' hops.
static bool below(llvm::StringRef path, llvm::StringRef root, llvm::StringRef &relative) {
    root = root.rtrim("/\\");
    if (!path.consume_front(root)) return false;
    if (!path.empty() && !llvm::sys::path::is_separator(path.front())) return false;
    relative = path.ltrim("/\\");
    return true;
}

static bool observedPath(llvm::StringRef path, const titan_clang_request &request) {
    llvm::StringRef relative;
    for (size_t i = 0; i < request.batch->root_count; ++i)
        if (below(path, request.batch->roots[i], relative)) return true;
    return false;
}

class Search final : public llvm::vfs::ProxyFileSystem {
    QueryState &state;
    const titan_clang_request &request;
    llvm::StringSet<> misses;

    void miss(const llvm::Twine &candidate, std::error_code ec) {
        if (ec != std::errc::no_such_file_or_directory && ec != std::errc::not_a_directory) return;
        auto path = candidate.str();
        if (observedPath(path, request) && misses.insert(path).second)
            state.observations.push_back({std::move(path), {}, {}});
    }
public:
    Search(llvm::IntrusiveRefCntPtr<llvm::vfs::FileSystem> base, QueryState &state,
           const titan_clang_request &request)
        : ProxyFileSystem(std::move(base)), state(state), request(request) {}

    llvm::ErrorOr<llvm::vfs::Status> status(const llvm::Twine &path) override {
        auto result = ProxyFileSystem::status(path);
        if (!result) miss(path, result.getError());
        return result;
    }

    llvm::ErrorOr<std::unique_ptr<llvm::vfs::File>> openFileForRead(const llvm::Twine &path) override {
        auto result = ProxyFileSystem::openFileForRead(path);
        if (!result) miss(path, result.getError());
        return result;
    }
};

class Includes final : public PPCallbacks {
    SourceManager &sm;
    QueryState &state;
public:
    Includes(SourceManager &sm, QueryState &state) : sm(sm), state(state) {}
    void LexedFileChanged(FileID id, LexedFileChangeReason reason, SrcMgr::CharacteristicKind,
                          FileID, SourceLocation) override {
        if (reason != LexedFileChangeReason::EnterFile || id == sm.getMainFileID()) return;
        auto file = sm.getFileEntryRefForID(id);
        if (!file) return;
        llvm::SmallString<128> resolved;
        auto name = file->getNameAsRequested();
        if (sm.getFileManager().getVirtualFileSystem().getRealPath(name, resolved)) resolved = name;
        auto contents = llvm::arrayRefFromStringRef(sm.getBufferData(id));
        state.observations.push_back({name.str(), resolved.str().str(), llvm::SHA256::hash(contents)});
    }
};

// Wire tags are independent of Clang enum ordinals. See clang/decode.titan.
enum TypeTag : uint8_t { Void, Bool, Integer, Floating, Pointer, Qualified, Array, Tag, Alias, Function, PlainChar };
enum Category : uint8_t { TypeName, Constant, Writable, ReadOnly, RValue, FunctionName };

class Facts {
    CompilerInstance &ci;
    ASTContext &ctx;
    const titan_clang_request &request;
    std::string &data;
    std::string &error;
    std::vector<llvm::SmallString<128>> roots;
    llvm::DenseSet<const RecordDecl *> emitted, queued;
    std::vector<const RecordDecl *> pending;
    struct Dotted { llvm::StringRef name; const MacroInfo *info; };
    llvm::DenseMap<const IdentifierInfo *, llvm::SmallVector<Dotted, 1>> byFirst;
    bool indexed = false;

    // Macros are looked up at the end of this ordered TU. No expression or
    // guessed field text enters the layout: require IDENT(.IDENT)+ tokens.
    void fieldMacros() {
        indexed = true;
        auto &pp = ci.getPreprocessor();
        for (const auto &entry : pp.macros(false)) {
            auto *info = pp.getMacroInfo(entry.first);
            if (!info || info->isFunctionLike()) continue;
            auto tokens = info->tokens();
            if (tokens.size() < 3 || tokens.size() > 95 || tokens.size() % 2 == 0) continue;
            size_t i = 0;
            for (; i < tokens.size(); ++i) {
                if (!(i & 1 ? tokens[i].is(tok::period) : tokens[i].is(tok::identifier))) break;
            }
            if (i == tokens.size())
                byFirst[tokens.front().getIdentifierInfo()].push_back({entry.first->getName(), info});
        }
    }

    struct Projection {
        Dotted macro;
        llvm::SmallVector<NamedDecl *, 4> path;
    };

    bool resolve(RecordDecl *root, Projection &projection) {
        auto tokens = projection.macro.info->tokens();
        for (size_t i = 0; i < tokens.size(); i += 2) {
            if (!root) return false;
            auto lookup = root->lookup(tokens[i].getIdentifierInfo());
            if (!lookup.isSingleResult()) return false;
            auto *decl = lookup.front();
            if (auto *indirect = llvm::dyn_cast<IndirectFieldDecl>(decl))
                projection.path.append(indirect->chain().begin(), indirect->chain().end());
            else if (llvm::isa<FieldDecl>(decl)) projection.path.push_back(decl);
            else return false;
            if (projection.path.size() > 48) { error = "C field macro path is too deep"; return false; }
            auto *field = llvm::cast<FieldDecl>(projection.path.back());
            root = field->getType()->getAsRecordDecl();
            if (root) root = root->getDefinition();
        }
        return true;
    }

    void append(const char *bytes, size_t size) {
        if (size > QueryState::limit - data.size()) {
            error = "C declaration reply exceeds the byte budget";
            return;
        }
        if (size) data.append(bytes, size);
    }
    void byte(uint8_t x) { append(reinterpret_cast<const char *>(&x), 1); }
    void number(uint32_t x) {
        char bytes[4];
        llvm::support::endian::write32le(bytes, x);
        append(bytes, 4);
    }
    void wide(uint64_t x) {
        char bytes[8];
        llvm::support::endian::write64le(bytes, x);
        append(bytes, 8);
    }
    void text(llvm::StringRef s) {
        number(s.size());
        append(s.data(), s.size());
    }

    void origin(SourceLocation location, titan_clang_namespace space, llvm::StringRef name,
                llvm::StringRef scope = "file") {
        auto &sm = ctx.getSourceManager();
        auto loc = sm.getExpansionLoc(location);
        llvm::SmallString<128> path(sm.getFilename(loc));
        llvm::sys::path::remove_dots(path, true);
        llvm::StringRef relative;
        size_t root = 0;
        for (size_t i = 0; i < roots.size(); ++i) {
            if (below(path, roots[i], relative)) { root = i + 1; break; }
        }
        if (!root) {
            if (sm.isWrittenInMainFile(loc)) relative = request.filename;
            else if (sm.isWrittenInBuiltinFile(loc)) relative = "<built-in>";
            else if (sm.isWrittenInCommandLineFile(loc)) relative = "<command-line>";
            else error = "unmapped C declaration origin: " + path.str().str();
        }
        number(root);
        text(llvm::sys::path::convert_to_slash(relative));
        byte(space);
        text(scope);
        text(name);
    }

    void tag(const TagDecl *decl) {
        auto *definition = decl->getDefinition();
        auto *canonical = decl->getCanonicalDecl();
        auto &sm = ctx.getSourceManager();
        auto loc = sm.getExpansionLoc(canonical->getLocation());
        std::string scope = "file", name = canonical->getNameAsString();
        if (name.empty()) {
            if (auto *alias = canonical->getTypedefNameForAnonDecl()) name = alias->getNameAsString();
            else name = "@" + std::to_string(sm.getFileOffset(loc));
        }
        if (!canonical->getDeclContext()->isTranslationUnit())
            scope = "local:" + std::to_string(sm.getFileOffset(loc));
        origin(loc, TITAN_CLANG_TAG, name, scope);
        byte(decl->isEnum() ? 2 : decl->isUnion() ? 1 : 0);
        byte(definition != nullptr);
        if (auto *enumeration = llvm::dyn_cast_or_null<EnumDecl>(definition)) {
            QualType carrier = enumeration->getIntegerType().getCanonicalType();
            auto *scalar = carrier->getAs<BuiltinType>();
            if (!scalar || !carrier->isIntegerType()) { error = "unsupported C enum representation"; return; }
            builtin(scalar, carrier);
        }
    }

    void builtin(const BuiltinType *type, QualType q) {
        unsigned rank;
        switch (type->getKind()) {
        case BuiltinType::Void: byte(Void); return;
        case BuiltinType::Bool: byte(Bool); return;
        case BuiltinType::Char_S: case BuiltinType::Char_U:
            byte(PlainChar); byte(q->isSignedIntegerType()); return;
        case BuiltinType::SChar: case BuiltinType::UChar: rank = 1; break;
        case BuiltinType::Short: case BuiltinType::UShort: rank = 2; break;
        case BuiltinType::Int: case BuiltinType::UInt: rank = 3; break;
        case BuiltinType::Long: case BuiltinType::ULong: rank = 4; break;
        case BuiltinType::LongLong: case BuiltinType::ULongLong: rank = 5; break;
        case BuiltinType::Int128: case BuiltinType::UInt128: rank = 6; break;
        case BuiltinType::Float: byte(Floating); byte(0); return;
        case BuiltinType::Double: byte(Floating); byte(1); return;
        case BuiltinType::LongDouble: byte(Floating); byte(2); return;
        default: error = "unsupported C scalar type: " + q.getAsString(); return;
        }
        byte(Integer);
        byte(rank);
        number(ctx.getTypeSize(q));
        byte(q->isSignedIntegerType());
    }

    // Labels belong to complete written prototypes, never to a synthesized
    // composite type. A partial declaration cannot erase or fill another
    // list; two different complete lists permanently revoke name authority.
    static const FunctionDecl *namedPrototype(const FunctionDecl *decl, unsigned count) {
        if (!decl || !count) return nullptr;
        const FunctionDecl *found = nullptr;
        llvm::DenseSet<const IdentifierInfo *> labels;
        for (const auto *candidate : decl->redecls()) {
            if (!candidate->hasWrittenPrototype() || candidate->getNumParams() != count) continue;
            labels.clear();
            for (const auto *param : candidate->parameters()) {
                const auto *id = param->getIdentifier();
                if (!id || !labels.insert(id).second) break;
            }
            if (labels.size() != count) continue;
            if (found) {
                for (unsigned i = 0; i < count; ++i)
                    if (candidate->getParamDecl(i)->getIdentifier() != found->getParamDecl(i)->getIdentifier())
                        return nullptr;
            } else found = candidate;
        }
        return found;
    }

    void prototype(const FunctionType *fn, const FunctionDecl *decl, unsigned depth) {
        switch (fn->getCallConv()) {
        case CC_C: byte(0); break;
        case CC_X86StdCall: byte(1); break;
        case CC_X86FastCall: byte(2); break;
        case CC_X86VectorCall: byte(3); break;
        case CC_Win64: byte(4); break;
        case CC_X86_64SysV: byte(5); break;
        default: error = "unsupported C calling convention"; return;
        }
        // C99 permits no zero-fixed variadic prototype. Zero fixed slots
        // plus default argument promotions therefore denotes f(), not f(void).
        const auto *proto = llvm::dyn_cast<FunctionProtoType>(fn);
        const unsigned count = proto ? proto->getNumParams() : 0;
        byte(!proto || proto->isVariadic());
        type(fn->getReturnType(), depth + 1);
        number(count);
        const auto *names = namedPrototype(decl, count);
        for (unsigned i = 0; i < count; i++) {
            auto *param = decl && i < decl->getNumParams() ? decl->getParamDecl(i) : nullptr;
            text(names ? names->getParamDecl(i)->getName() : "");
            type(param ? param->getType() : proto->getParamType(i), depth + 1);
        }
        // Function declarations can have visibility, linkage or diagnostic
        // attributes which aren't part of the C pointer type. Obtain actual
        // argument-passing attributes from the prototype, including typedefs.
        const auto info = fn->getExtInfo();
        llvm::SmallVector<std::string, 4> attributes;
        if (info.getHasRegParm()) attributes.push_back("regparm(" + std::to_string(info.getRegParm()) + ")");
        if (info.getNoCallerSavedRegs()) attributes.push_back("no_caller_saved_registers");
        if (info.getCmseNSCall()) attributes.push_back("cmse_nonsecure_call");
        for (unsigned i = 0; i < count && proto->hasExtParameterInfos(); ++i) {
            const auto parameter = proto->getExtParameterInfo(i);
            if (parameter.getABI() != ParameterABI::Ordinary || parameter.hasPassObjectSize()) {
                error = "unsupported C parameter ABI";
                return;
            }
        }
        number(attributes.size());
        for (const auto &attr : attributes) text(attr);
    }

    void type(QualType q, unsigned depth = 0, const FunctionDecl *decl = nullptr) {
        if (!error.empty()) return;
        if (depth > 48) { error = "C type nesting exceeds 48"; return; }
        if (q.isLocalConstQualified() || q.isLocalVolatileQualified()) {
            byte(Qualified);
            byte(q.isLocalConstQualified());
            byte(q.isLocalVolatileQualified());
            type(q.getLocalUnqualifiedType(), depth + 1, decl);
        } else if (auto *alias = llvm::dyn_cast<TypedefType>(q.getTypePtr())) {
            byte(Alias);
            origin(alias->getDecl()->getLocation(), TITAN_CLANG_ORDINARY, alias->getDecl()->getName());
            type(alias->desugar(), depth + 1);
        } else if (auto *scalar = llvm::dyn_cast<BuiltinType>(q.getTypePtr())) builtin(scalar, q);
        else if (auto *ptr = llvm::dyn_cast<PointerType>(q.getTypePtr())) {
            byte(Pointer);
            type(ptr->getPointeeType(), depth + 1);
        } else if (auto *array = llvm::dyn_cast<ArrayType>(q.getTypePtr())) {
            byte(Array);
            if (auto *fixed = llvm::dyn_cast<ConstantArrayType>(array)) {
                if (fixed->getSize().getActiveBits() > 63) { error = "C array bound is too large"; return; }
                byte(1);
                wide(fixed->getSize().getZExtValue());
            } else if (llvm::isa<IncompleteArrayType>(array)) byte(0);
            else { error = "variable-length C array in declaration"; return; }
            type(array->getElementType(), depth + 1);
        } else if (auto *named = llvm::dyn_cast<TagType>(q.getTypePtr())) {
            byte(Tag);
            tag(named->getDecl());
        } else if (auto *fn = llvm::dyn_cast<FunctionType>(q.getTypePtr())) {
            byte(Function);
            prototype(fn, decl, depth);
        } else {
            auto next = q.getSingleStepDesugaredType(ctx);
            if (next == q) error = "unsupported C type: " + q.getAsString();
            else type(next, depth + 1, decl);
        }
    }

    void layout(QualType q) {
        auto *record = q->getAsRecordDecl();
        if (!record || !record->getDefinition()) { byte(0); return; }
        byte(1);
        record = record->getDefinition();
        emitted.insert(record);
        const auto &layout = ctx.getASTRecordLayout(record);
        wide(layout.getSize().getQuantity());
        number(layout.getAlignment().getQuantity());
        // Clang inserts IndirectFieldDecls immediately after their anonymous
        // container. Keep the promoted leaves in declaration order, with the
        // actual storage path rather than pretending they are extra fields.
        if (!indexed) fieldMacros();
        uint32_t count = 0;
        std::vector<Projection> aliases;
        for (auto *d : record->decls()) {
            auto *field = llvm::dyn_cast<FieldDecl>(d);
            if ((!field || field->isAnonymousStructOrUnion()) && !llvm::isa<IndirectFieldDecl>(d)) continue;
            if (++count > 65535) { error = "too many C record fields"; return; }
            auto *id = llvm::cast<NamedDecl>(d)->getIdentifier();
            if (!id) continue;
            auto found = byFirst.find(id);
            if (found == byFirst.end()) continue;
            for (const auto &candidate : found->second) {
                Projection projection{candidate, {}};
                if (resolve(record, projection)) {
                    if (++count > 65535) { error = "too many C record fields"; return; }
                    aliases.push_back(std::move(projection));
                }
                if (!error.empty()) return;
            }
        }
        number(count);
        auto emit = [&](FieldDecl *field, llvm::ArrayRef<NamedDecl *> path, const Dotted *alias) {
            if (path.size() > 48) { error = "promoted C field path is too deep"; return; }

            uint64_t offset = 0;
            auto ty = field->getType();
            unsigned align = field->isBitField() ? 0 : ctx.getDeclAlign(field, true).getQuantity();
            if (path.empty()) offset = layout.getFieldOffset(field->getFieldIndex());
            for (auto *part : path) {
                auto *step = llvm::cast<FieldDecl>(part);
                offset += ctx.getFieldOffset(step);
                // The leaf already carries its declared qualifiers. Clang's
                // canonical array qualifiers include those of the element.
                if (step != field) {
                    if (step->getType().isConstQualified()) ty.addConst();
                    if (step->getType().isVolatileQualified()) ty.addVolatile();
                }
                if (!step->isBitField())
                    align = std::min<unsigned>(align, ctx.getDeclAlign(step, true).getQuantity());
            }
            while (align > 1 && (offset % (uint64_t(align) * 8))) align >>= 1;
            // Materializing a record by value needs every reachable
            // by-value layout, even if the child tag has no C spelling.
            // getBaseElementType strips arrays but never follows a pointer.
            if (auto *child = ctx.getBaseElementType(ty)->getAsRecordDecl()) {
                auto *definition = child->getDefinition();
                if (definition && !emitted.contains(definition) && queued.insert(definition).second) {
                    if (pending.size() == 65535) { error = "too many nested C layouts"; return; }
                    pending.push_back(definition);
                }
            }
            text(alias ? alias->name : field->getName());
            type(ty);
            wide(offset);
            byte(field->isBitField());
            if (field->isBitField()) number(field->getBitWidthValue());
            number(align);
            byte(ty->isIncompleteArrayType());
            number(path.size());
            for (auto *part : path) {
                auto *step = llvm::cast<FieldDecl>(part);
                number(step->getFieldIndex());
                text(step->getName());
                wide(ctx.getFieldOffset(step));
                byte(step->getParent()->isUnion());
            }
            byte(alias != nullptr);
            if (alias) {
                origin(alias->info->getDefinitionLoc(), TITAN_CLANG_MACRO, alias->name);
                macroDigest(*alias->info);
            }
        };
        for (auto *d : record->decls()) {
            if (auto *promoted = llvm::dyn_cast<IndirectFieldDecl>(d))
                emit(promoted->getAnonField(), promoted->chain(), nullptr);
            else if (auto *field = llvm::dyn_cast<FieldDecl>(d); field && !field->isAnonymousStructOrUnion())
                emit(field, {}, nullptr);
            if (!error.empty()) return;
        }
        llvm::sort(aliases, [](const Projection &a, const Projection &b) { return a.macro.name < b.macro.name; });
        for (const auto &alias : aliases) {
            emit(llvm::cast<FieldDecl>(alias.path.back()), alias.path, &alias.macro);
            if (!error.empty()) return;
        }
    }

    // Values are encoded as little-endian bits, not decimal strings or host integers.
    void constant(const llvm::APInt &bits) {
        byte(1);
        number((bits.getBitWidth() + 7) / 8);
        for (unsigned offset = 0; offset < bits.getBitWidth(); offset += 8)
            byte(bits.extractBitsAsZExtValue(std::min(8u, bits.getBitWidth() - offset), offset));
    }

    void macroDigest(const MacroInfo &info) {
        llvm::SHA256 hash;
        auto &pp = ci.getPreprocessor();
        for (const Token &token : info.tokens()) {
            auto spelling = pp.getSpelling(token);
            char header[8];
            llvm::support::endian::write32le(header, token.getKind());
            llvm::support::endian::write32le(header + 4, spelling.size());
            hash.update(llvm::StringRef(header, sizeof(header)));
            hash.update(spelling);
        }
        auto bytes = hash.final();
        append(reinterpret_cast<const char *>(bytes.data()), bytes.size());
    }

    void macro(const titan_clang_question &question, size_t index) {
        auto *info = ci.getPreprocessor().getMacroInfo(&ctx.Idents.get(question.name));
        if (!info || info->isFunctionLike()) {
            error = std::string("expected an object-like C macro: ") + question.name;
            return;
        }
        auto *id = &ctx.Idents.get("__titan_query_" + std::to_string(index));
        for (auto *d : ctx.getTranslationUnitDecl()->lookup(id)) {
            auto *alias = llvm::dyn_cast<TypedefNameDecl>(d);
            if (!alias) continue;
            auto *expression = llvm::dyn_cast<TypeOfExprType>(alias->getUnderlyingType().getTypePtr());
            if (!expression) continue;
            auto *value = expression->getUnderlyingExpr()->IgnoreParens();
            origin(info->getDefinitionLoc(), TITAN_CLANG_MACRO, question.name);
            QualType q = value->getType();
            const auto *ref = llvm::dyn_cast<DeclRefExpr>(value->IgnoreParenImpCasts());
            type(q, 0, ref ? llvm::dyn_cast<FunctionDecl>(ref->getDecl()) : nullptr);
            layout(q);
            Category kind = RValue;
            if (q->isFunctionType()) kind = FunctionName;
            else if (value->isLValue())
                kind = value->isModifiableLvalue(ctx) == Expr::MLV_Valid ? Writable : ReadOnly;
            else {
                Expr::EvalResult result;
                if (value->EvaluateAsRValue(result, ctx) && !result.HasSideEffects) {
                    if (result.Val.isInt()) { constant(result.Val.getInt()); kind = Constant; }
                    else if (result.Val.isFloat()) {
                        constant(result.Val.getFloat().bitcastToAPInt());
                        kind = Constant;
                    }
                }
            }
            if (kind != Constant) byte(0);
            byte(kind);
            macroDigest(*info);
            enumOwner(ref ? ref->getDecl() : nullptr);
            return;
        }
        error = std::string("missing macro expression: ") + question.name;
    }

    void enumOwner(const Decl *declaration) {
        auto *enumerator = llvm::dyn_cast_or_null<EnumConstantDecl>(declaration);
        byte(enumerator != nullptr);
        if (enumerator) tag(llvm::cast<EnumDecl>(enumerator->getDeclContext()));
    }

    void declaration(const titan_clang_question &question, size_t index) {
        if (question.space == TITAN_CLANG_MACRO) { macro(question, index); return; }
        auto declarations = ctx.getTranslationUnitDecl()->lookup(&ctx.Idents.get(question.name));
        auto space = question.space;
        if (space == TITAN_CLANG_VALUE_NAME) {
            auto *info = ci.getPreprocessor().getMacroInfo(&ctx.Idents.get(question.name));
            if (info && !info->isFunctionLike()) { macro(question, index); return; }
            space = TITAN_CLANG_ORDINARY;
        }
        if (space == TITAN_CLANG_TYPE_NAME) {
            space = TITAN_CLANG_TAG;
            for (auto *decl : declarations) {
                if (llvm::isa<TypedefNameDecl>(decl)) { space = TITAN_CLANG_ORDINARY; break; }
            }
        }
        for (auto *decl : declarations) {
            QualType q;
            if (space == TITAN_CLANG_TAG) {
                auto *tag = llvm::dyn_cast<TagDecl>(decl);
                if (!tag) continue;
                q = ctx.getCanonicalTagType(tag);
            } else if (auto *alias = llvm::dyn_cast<TypedefNameDecl>(decl)) {
                q = ctx.getTypedefType(ElaboratedTypeKeyword::None, {}, alias);
            } else if (auto *value = llvm::dyn_cast<ValueDecl>(decl)) q = value->getType();
            else continue;
            origin(decl->getLocation(), space, question.name);
            type(q, 0, llvm::dyn_cast<FunctionDecl>(decl));
            layout(q);
            if (auto *enumerator = llvm::dyn_cast<EnumConstantDecl>(decl)) {
                constant(enumerator->getInitVal());
                byte(Constant);
            } else {
                byte(0);
                if (llvm::isa<FunctionDecl>(decl)) byte(FunctionName);
                else if (llvm::isa<VarDecl>(decl))
                    byte(q.isConstQualified() || q->isArrayType() ? ReadOnly : Writable);
                else byte(TypeName);
            }
            enumOwner(decl);
            return;
        }
        error = std::string("unknown C declaration: ") + question.name;
    }

public:
    Facts(CompilerInstance &ci, const titan_clang_request &request, std::string &data, std::string &error)
        : ci(ci), ctx(ci.getASTContext()), request(request), data(data), error(error) {
        roots.reserve(request.batch->root_count);
        for (size_t i = 0; i < request.batch->root_count; ++i) {
            roots.emplace_back(request.batch->roots[i]);
            llvm::sys::path::remove_dots(roots.back(), true);
        }
    }

    bool encode(const std::vector<Observation> &observations, titan_clang_result &out) {
        const auto &batch = *request.batch;
        number(batch.question_count);
        for (size_t i = 0; i < batch.question_count; i++) {
            declaration(batch.questions[i], i + 1);
            if (!error.empty()) { out.failed_question = i + 1; return false; }
        }
        // The explicit prefix is indexed by the caller. Append a separate
        // deterministic breadth-first closure, not synthetic C queries.
        const size_t start = data.size();
        number(0);
        if (!error.empty()) return false;
        uint32_t extra = 0;
        for (size_t i = 0; i < pending.size(); ++i) {
            auto *record = pending[i];
            if (emitted.contains(record)) continue;
            if (batch.question_count + extra >= 65535) {
                error = "too many C declarations";
                return false;
            }
            tag(record);
            layout(ctx.getCanonicalTagType(record));
            if (!error.empty()) return false;
            ++extra;
        }
        llvm::support::endian::write32le(data.data() + start, extra);
        number(observations.size());
        for (const auto &item : observations) {
            text(item.candidate);
            byte(!item.resolved.empty());
            if (!item.resolved.empty()) {
                text(item.resolved);
                append(reinterpret_cast<const char *>(item.digest.data()), item.digest.size());
            }
        }
        if (!error.empty()) return false;
        out.answer = data.data();
        out.answer_length = data.size();
        return true;
    }
};
} // namespace

llvm::IntrusiveRefCntPtr<llvm::vfs::FileSystem> QueryState::watch(
    llvm::IntrusiveRefCntPtr<llvm::vfs::FileSystem> base, const titan_clang_request &request) {
    return llvm::makeIntrusiveRefCnt<Search>(std::move(base), *this, request);
}

void QueryState::enter(CompilerInstance &ci) {
    ci.getPreprocessor().addPPCallbacks(std::make_unique<Includes>(ci.getSourceManager(), *this));
}

bool QueryState::answer(CompilerInstance &ci, const titan_clang_request &request,
                        titan_clang_result &out, std::string &error) {
    return Facts(ci, request, bytes, error).encode(observations, out);
}
