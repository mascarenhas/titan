#include "query.hpp"
#include <clang/AST/ASTContext.h>
#include <clang/AST/Decl.h>
#include <clang/AST/Expr.h>
#include <clang/AST/RecordLayout.h>
#include <clang/AST/RecursiveASTVisitor.h>
#include <clang/AST/TypeLoc.h>
#include <clang/Basic/Builtins.h>
#include <clang/Basic/FileManager.h>
#include <clang/Basic/SourceManager.h>
#include <clang/Frontend/CompilerInstance.h>
#include <clang/Lex/PPCallbacks.h>
#include <clang/Lex/Preprocessor.h>
#include <llvm/ADT/DenseMap.h>
#include <llvm/ADT/DenseSet.h>
#include <llvm/ADT/SmallPtrSet.h>
#include <llvm/ADT/StringSet.h>
#include <llvm/Support/Endian.h>
#include <llvm/Support/Path.h>
#include <llvm/Support/SHA256.h>
#include <deque>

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
    const std::unordered_map<size_t, titan_bridge::IncompleteProbe> &incompleteProbes;
    const std::unordered_map<size_t, unsigned> &probeCompoundLiterals;
    std::string &data;
    std::string &error;
    std::vector<llvm::SmallString<128>> roots;
    size_t searchRootCount = 0;
    mutable bool macroTagsIndexed = false;
    mutable llvm::DenseMap<const TagDecl *, std::string> macroTagOrdinal;
    llvm::DenseSet<const RecordDecl *> emittedTag, emittedNatural, customAligned, queued;
    std::vector<const RecordDecl *> pending;
    struct Dotted {
        const IdentifierInfo *id;
        llvm::StringRef name;
        SourceLocation loc;
        std::array<uint8_t, 32> digest;
        llvm::SmallVector<const IdentifierInfo *, 4> fields;
    };
    enum BlockedKind : uint8_t {
        BlockedUnsupported = 0,
        BlockedMissingSegment = 1,
        BlockedNonAggregate = 2,
        BlockedIncompleteOwner = 3,
    };
    struct Blocked {
        llvm::StringRef name;
        std::string expansion;
        BlockedKind kind;
        llvm::StringRef segment;
        QualType owner;
    };
    std::deque<Dotted> dottedMacros;
    llvm::DenseMap<const IdentifierInfo *, llvm::SmallVector<const Dotted *, 1>> byFirst;
    llvm::DenseMap<const IdentifierInfo *, const Dotted *> dottedByName;
    llvm::DenseMap<const IdentifierInfo *, const TypedefNameDecl *> queryProbes;
    bool indexed = false;
    bool probesIndexed = false;

    const TypedefNameDecl *findQueryProbe(size_t index) {
        if (!probesIndexed) {
            probesIndexed = true;
            auto *probeId = &ctx.Idents.get("__titan_query_probe");
            for (auto *d : ctx.getTranslationUnitDecl()->lookup(probeId)) {
                auto *fn = llvm::dyn_cast<FunctionDecl>(d);
                if (!fn || !fn->hasBody()) continue;
                if (auto *body = llvm::dyn_cast<CompoundStmt>(fn->getBody())) {
                    for (const Stmt *stmt : body->body()) {
                        auto *ds = llvm::dyn_cast<DeclStmt>(stmt);
                        if (!ds) continue;
                        for (const Decl *decl : ds->decls()) {
                            if (auto *td = llvm::dyn_cast<TypedefNameDecl>(decl); td && td->getIdentifier())
                                queryProbes[td->getIdentifier()] = td;
                        }
                    }
                }
            }
        }
        auto *id = &ctx.Idents.get("__titan_query_" + std::to_string(index));
        if (auto it = queryProbes.find(id); it != queryProbes.end()) return it->second;
        return nullptr;
    }

    static constexpr unsigned kMaxFieldExpandDepth = 32;
    static constexpr unsigned kMaxFieldExpandSteps = 256;
    static constexpr unsigned kMaxBlockedTokens = 96;
    static constexpr unsigned kMaxBlockedTextBytes = 256;

    static bool isWordToken(const Token &tok) {
        return tok.isAnyIdentifier() || tok.is(tok::numeric_constant);
    }

    static bool expandAnyMacroTokens(Preprocessor &pp, const MacroInfo *info,
                                     llvm::SmallVectorImpl<Token> &out,
                                     llvm::SmallPtrSetImpl<const IdentifierInfo *> &active,
                                     unsigned depth, unsigned &steps, bool inheritSpace) {
        if (depth > kMaxFieldExpandDepth) return false;
        bool first = true;
        for (const Token &tok : info->tokens()) {
            if (++steps > kMaxFieldExpandSteps) return false;
            bool leadSpace = first ? (inheritSpace || tok.hasLeadingSpace()) : tok.hasLeadingSpace();
            first = false;
            if (tok.is(tok::identifier)) {
                const auto *id = tok.getIdentifierInfo();
                if (auto *sub = id ? pp.getMacroInfo(id) : nullptr;
                    sub && !sub->isFunctionLike() && !active.contains(id)) {
                    active.insert(id);
                    bool ok = expandAnyMacroTokens(pp, sub, out, active, depth + 1, steps, leadSpace);
                    active.erase(id);
                    if (!ok) return false;
                    continue;
                }
            }
            if (out.size() >= kMaxBlockedTokens) return false;
            Token copy = tok;
            if (leadSpace) copy.setFlag(Token::LeadingSpace);
            out.push_back(copy);
        }
        return true;
    }

    bool expandMacroText(const IdentifierInfo *id, const MacroInfo *info,
                         std::string &outText, bool &isIdentity) const {
        auto &pp = ci.getPreprocessor();
        llvm::SmallVector<Token, 8> expanded;
        llvm::SmallPtrSet<const IdentifierInfo *, 8> active;
        active.insert(id);
        unsigned steps = 0;
        isIdentity = false;
        if (!expandAnyMacroTokens(pp, info, expanded, active, 0, steps, false)) {
            outText = "<macro expansion failed>";
            return true;
        }
        if (expanded.size() == 1 && expanded[0].is(tok::identifier) &&
            expanded[0].getIdentifierInfo() == id) {
            isIdentity = true;
            return false;
        }
        outText.clear();
        for (size_t i = 0; i < expanded.size(); ++i) {
            std::string spelling = pp.getSpelling(expanded[i]);
            if (i > 0 && (expanded[i].hasLeadingSpace() ||
                          (isWordToken(expanded[i - 1]) && isWordToken(expanded[i])))) {
                outText.push_back(' ');
            }
            if (outText.size() + spelling.size() > kMaxBlockedTextBytes) {
                outText = "<macro expansion failed>";
                return true;
            }
            outText.append(spelling);
        }
        return true;
    }

    Blocked diagnoseDotted(QualType rootTy, const Dotted &macro) const {
        std::string expansion;
        for (size_t i = 0; i < macro.fields.size(); ++i) {
            if (i > 0) expansion.push_back('.');
            expansion.append(macro.fields[i]->getName());
        }
        QualType owner = rootTy.getUnqualifiedType();
        for (const IdentifierInfo *seg : macro.fields) {
            auto *rec = owner->getAsRecordDecl();
            if (!rec) return {macro.name, std::move(expansion), BlockedNonAggregate, seg->getName(), owner};
            auto *def = rec->getDefinition();
            if (!def) return {macro.name, std::move(expansion), BlockedIncompleteOwner, seg->getName(), owner};
            auto lookup = def->lookup(seg);
            if (!lookup.isSingleResult())
                return {macro.name, std::move(expansion), BlockedMissingSegment, seg->getName(), owner};
            auto *decl = lookup.front();
            FieldDecl *field = nullptr;
            if (auto *ind = llvm::dyn_cast<IndirectFieldDecl>(decl)) field = ind->getAnonField();
            else field = llvm::dyn_cast<FieldDecl>(decl);
            if (!field)
                return {macro.name, std::move(expansion), BlockedMissingSegment, seg->getName(), owner};
            owner = field->getType().getUnqualifiedType();
        }
        return {macro.name, std::move(expansion), BlockedUnsupported, {}, {}};
    }

    static bool expandFieldTokens(Preprocessor &pp, const MacroInfo *info,
                                  llvm::SmallVectorImpl<Token> &out,
                                  llvm::SmallPtrSetImpl<const IdentifierInfo *> &active,
                                  unsigned depth, unsigned &steps) {
        if (depth > kMaxFieldExpandDepth) return false;
        for (const Token &tok : info->tokens()) {
            if (++steps > kMaxFieldExpandSteps) return false;
            if (tok.is(tok::identifier)) {
                const auto *id = tok.getIdentifierInfo();
                if (auto *sub = id ? pp.getMacroInfo(id) : nullptr;
                    sub && !sub->isFunctionLike() && !active.contains(id)) {
                    active.insert(id);
                    bool ok = expandFieldTokens(pp, sub, out, active, depth + 1, steps);
                    active.erase(id);
                    if (!ok) return false;
                    continue;
                }
                if (out.size() >= 95) return false;
                out.push_back(tok);
            } else if (tok.is(tok::period)) {
                if (out.size() >= 95) return false;
                out.push_back(tok);
            } else {
                return false;
            }
        }
        return true;
    }

    std::array<uint8_t, 32> computeMacroDigest(llvm::ArrayRef<Token> tokens) const {
        llvm::SHA256 hash;
        auto &pp = ci.getPreprocessor();
        for (const Token &token : tokens) {
            auto spelling = pp.getSpelling(token);
            char header[8];
            llvm::support::endian::write32le(header, token.getKind());
            llvm::support::endian::write32le(header + 4, spelling.size());
            hash.update(llvm::StringRef(header, sizeof(header)));
            hash.update(spelling);
        }
        return hash.final();
    }

    // Macros are looked up at the end of this ordered TU, expanding transitive
    // object-like macro chains under strict depth/step/token bounds with C99
    // cycle protection. Require pure IDENT(.IDENT)+ tokens; store only the
    // precomputed digest and field chain so layout projections stay zero-copy.
    void fieldMacros() {
        indexed = true;
        auto &pp = ci.getPreprocessor();
        for (const auto &entry : pp.macros(false)) {
            auto *info = pp.getMacroInfo(entry.first);
            if (!info || info->isFunctionLike() || info->tokens().empty() || info->tokens().size() > 95) continue;
            llvm::SmallVector<Token, 8> expanded;
            llvm::SmallPtrSet<const IdentifierInfo *, 8> active;
            active.insert(entry.first);
            unsigned steps = 0;
            if (!expandFieldTokens(pp, info, expanded, active, 0, steps)) continue;
            if (expanded.size() < 3 || expanded.size() > 95 || expanded.size() % 2 == 0) continue;
            llvm::SmallVector<const IdentifierInfo *, 4> fields;
            size_t i = 0;
            for (; i < expanded.size(); ++i) {
                if (i & 1) {
                    if (!expanded[i].is(tok::period)) break;
                } else {
                    if (!expanded[i].is(tok::identifier) || !expanded[i].getIdentifierInfo()) break;
                    fields.push_back(expanded[i].getIdentifierInfo());
                }
            }
            if (i == expanded.size()) {
                auto digest = computeMacroDigest(expanded);
                dottedMacros.push_back({entry.first, entry.first->getName(), info->getDefinitionLoc(),
                                        digest, std::move(fields)});
                const Dotted *stored = &dottedMacros.back();
                byFirst[stored->fields.front()].push_back(stored);
                dottedByName[entry.first] = stored;
            }
        }
    }

    struct Projection {
        const Dotted *macro;
        llvm::SmallVector<NamedDecl *, 4> path;
    };

    bool resolve(RecordDecl *root, Projection &projection) {
        for (const IdentifierInfo *id : projection.macro->fields) {
            if (!root) return false;
            auto lookup = root->lookup(id);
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

    static bool hasDotDot(llvm::StringRef path) {
        for (auto it = llvm::sys::path::begin(path), end = llvm::sys::path::end(path); it != end; ++it)
            if (*it == "..") return true;
        return false;
    }

    size_t matchSearchRoots(llvm::StringRef candidate, bool raw, llvm::SmallString<128> &relStorage) const {
        llvm::StringRef rel;
        size_t best = 0;
        size_t bestLen = 0;
        for (size_t i = 0; i < searchRootCount; ++i) {
            llvm::StringRef fullRoot = raw ? llvm::StringRef(request.batch->roots[i]) : llvm::StringRef(roots[i]);
            if (!below(candidate, fullRoot, rel)) continue;
            llvm::SmallString<128> cleaned(rel);
            if (raw) {
                llvm::sys::path::remove_dots(cleaned, true);
                if (cleaned == ".." || cleaned.starts_with("../") || cleaned.starts_with("..\\"))
                    continue;
            }
            const size_t len = fullRoot.rtrim("/\\").size();
            if (!best || len > bestLen) {
                best = i + 1;
                bestLen = len;
                relStorage = cleaned;
            }
        }
        return best;
    }

    size_t matchAnchorRoots(llvm::StringRef candidate, bool raw, llvm::SmallString<128> &relStorage) const {
        llvm::StringRef rel;
        for (size_t i = searchRootCount; i < roots.size(); ++i) {
            llvm::StringRef fullRoot = raw ? llvm::StringRef(request.batch->roots[i]) : llvm::StringRef(roots[i]);
            if (!below(candidate, fullRoot, rel)) continue;
            llvm::SmallString<128> cleaned(rel);
            if (raw) {
                llvm::sys::path::remove_dots(cleaned, true);
                if (cleaned == ".." || cleaned.starts_with("../") || cleaned.starts_with("..\\"))
                    continue;
            }
            relStorage = cleaned;
            return i + 1;
        }
        return 0;
    }

    size_t matchRoots(llvm::StringRef candidate, llvm::SmallString<128> &relStorage) const {
        // Explicit search roots (-I, -isystem) precede synthetic quoted/parent
        // origin anchors so later source:* anchors never shadow a controlling -I.
        // Among explicit search roots, pick the strictly longest trimmed prefix
        // with lowest index breaking equal-length ties.
        // Keep raw matches ahead of dot-folding; when the candidate itself has
        // '..', check raw anchors before folding into a lexical search root.
        if (size_t hit = matchSearchRoots(candidate, true, relStorage)) return hit;
        llvm::SmallString<128> normPath(candidate);
        llvm::sys::path::remove_dots(normPath, true);
        if (hasDotDot(candidate)) {
            if (size_t hit = matchAnchorRoots(candidate, true, relStorage)) return hit;
            if (size_t hit = matchSearchRoots(normPath, false, relStorage)) return hit;
        } else {
            if (size_t hit = matchSearchRoots(normPath, false, relStorage)) return hit;
            if (size_t hit = matchAnchorRoots(candidate, true, relStorage)) return hit;
        }
        return matchAnchorRoots(normPath, false, relStorage);
    }

    void origin(SourceLocation location, titan_clang_namespace space, llvm::StringRef name,
                llvm::StringRef scope = "file") {
        auto &sm = ctx.getSourceManager();
        auto loc = sm.getExpansionLoc(location);
        llvm::SmallString<128> rawPath(sm.getFilename(loc));
        const bool special = sm.isWrittenInMainFile(loc) || sm.isWrittenInBuiltinFile(loc) ||
                             sm.isWrittenInCommandLineFile(loc);
        llvm::SmallString<128> relStorage;
        // Match Clang's reported spelling first so ordinary relative -I roots
        // (e.g. -I inc, -I ./inc) match directly before absolutizing env roots.
        size_t root = matchRoots(rawPath, relStorage);
        if (!root && !rawPath.empty() && !llvm::sys::path::is_absolute(rawPath) && !special) {
            sm.getFileManager().makeAbsolutePath(rawPath);
            root = matchRoots(rawPath, relStorage);
        }
        llvm::StringRef relative = relStorage;
        if (!root) {
            if (sm.isWrittenInMainFile(loc)) relative = request.filename;
            else if (sm.isWrittenInBuiltinFile(loc)) relative = "<built-in>";
            else if (sm.isWrittenInCommandLineFile(loc)) relative = "<command-line>";
            else {
                llvm::sys::path::remove_dots(rawPath, true);
                error = "unmapped C declaration origin: " + rawPath.str().str();
            }
        }
        number(root);
        text(llvm::sys::path::convert_to_slash(relative));
        byte(space);
        text(scope);
        text(name);
    }

    struct MacroTagIndexer final : RecursiveASTVisitor<MacroTagIndexer> {
        const SourceManager &sm;
        llvm::DenseMap<const TagDecl *, std::string> &ordinals;
        llvm::DenseMap<unsigned, unsigned> anonCounts;
        llvm::DenseMap<std::pair<unsigned, const IdentifierInfo *>, unsigned> namedCounts;
        llvm::DenseSet<const TagDecl *> seenDecls;
        MacroTagIndexer(const SourceManager &sm, llvm::DenseMap<const TagDecl *, std::string> &ordinals)
            : sm(sm), ordinals(ordinals) {}
        bool record(const TagDecl *decl) {
            if (!decl) return true;
            const auto raw = decl->getLocation();
            if (!raw.isMacroID() || !seenDecls.insert(decl).second) return true;
            auto *canon = decl->getCanonicalDecl();
            const auto top = sm.getExpansionLoc(raw);
            // Separate anonymous tags (which never merge with prior declarations in C)
            // from named/typedef'd tags, and key named tags by (expansion, name), so an
            // earlier forward declaration or elaborated reference cannot shift ordinals.
            const auto *alias = canon->getTypedefNameForAnonDecl();
            const auto *id = canon->getIdentifier() ? canon->getIdentifier() : (alias ? alias->getIdentifier() : nullptr);
            if (id && canon->getDeclContext()->isTranslationUnit()) return true;
            const unsigned ord = id
                ? ++namedCounts[{top.getRawEncoding(), id}]
                : ++anonCounts[top.getRawEncoding()];
            if (decl == canon)
                ordinals.try_emplace(canon, (id ? "n" : "") + std::to_string(ord));
            return true;
        }
        bool visitRef(TagDecl *d) {
            if (!d || !d->getLocation().isMacroID()) return true;
            // Compound literals and typeof expressions reference embedded TagDecl
            // definitions via TypeLoc/Type without placing them directly in a DeclContext.
            if (!d->isThisDeclarationADefinition()) return record(d);
            if (seenDecls.find(d) == seenDecls.end()) return TraverseDecl(d);
            return true;
        }
        bool VisitTagDecl(TagDecl *d) { return record(d); }
        bool VisitTagType(TagType *t) { return visitRef(t->getDecl()); }
        bool VisitTagTypeLoc(TagTypeLoc tl) { return visitRef(tl.getDecl()); }
    };

    std::string tagCoord(const TagDecl *canonical) {
        auto &sm = ctx.getSourceManager();
        const auto raw = canonical->getLocation();
        const auto top = sm.getExpansionLoc(raw);
        if (!raw.isMacroID()) return std::to_string(sm.getFileOffset(top));
        if (!macroTagsIndexed) {
            macroTagsIndexed = true;
            MacroTagIndexer indexer(sm, macroTagOrdinal);
            indexer.TraverseDecl(ctx.getTranslationUnitDecl());
        }
        auto it = macroTagOrdinal.find(canonical);
        if (it == macroTagOrdinal.end()) {
            error = "missing macro-expanded C tag ordinal";
            return "";
        }
        return std::to_string(sm.getFileOffset(top)) + ":" + it->second;
    }

    void tag(const TagDecl *decl) {
        auto *definition = decl->getDefinition();
        auto *canonical = decl->getCanonicalDecl();
        auto &sm = ctx.getSourceManager();
        const auto raw = canonical->getLocation();
        const auto loc = sm.getExpansionLoc(raw);
        std::string scope = "file", name = canonical->getNameAsString();
        std::string coord;
        if (name.empty()) {
            if (auto *alias = canonical->getTypedefNameForAnonDecl()) name = alias->getNameAsString();
            else {
                coord = tagCoord(canonical);
                name = "@" + coord;
            }
        }
        if (!canonical->getDeclContext()->isTranslationUnit()) {
            if (coord.empty()) coord = tagCoord(canonical);
            scope = "local:" + coord;
        }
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
        const bool hasRedecls = decl && (decl->getFirstDecl() != decl->getMostRecentDecl());
        for (unsigned i = 0; i < count; i++) {
            auto *param = !hasRedecls && decl && i < decl->getNumParams() ? decl->getParamDecl(i) : nullptr;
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

    bool isBareTag(QualType q) const {
        for (unsigned depth = 0; depth <= 48; ++depth) {
            q = q.getLocalUnqualifiedType();
            if (llvm::isa<TypedefType>(q.getTypePtr())) return false;
            if (llvm::isa<TagType>(q.getTypePtr())) return true;
            auto next = q.getSingleStepDesugaredType(ctx);
            if (next == q) return false;
            q = next;
        }
        return false;
    }

    void enqueueRecord(QualType q) {
        if (auto *child = ctx.getBaseElementType(q)->getAsRecordDecl()) {
            auto *definition = child->getDefinition();
            if (definition && queued.insert(definition).second) {
                if (pending.size() == 65535) { error = "too many nested C layouts"; return; }
                pending.push_back(definition);
            }
        }
    }

    void layout(QualType q) {
        auto *record = q->getAsRecordDecl();
        if (!record || !record->getDefinition()) { byte(0); return; }
        byte(1);
        record = record->getDefinition();
        const auto &layout = ctx.getASTRecordLayout(record);
        const uint64_t recordAlign = layout.getAlignment().getQuantity();
        const uint64_t typeAlign = ctx.getTypeAlignInChars(q).getQuantity();
        if (typeAlign == 0 || typeAlign > UINT32_MAX) { error = "C type alignment is too large"; return; }
        // Preserve canonical tag evidence whenever any typedef diverges from
        // the tag's own alignment (either raised or lowered).
        if (isBareTag(q)) {
            emittedTag.insert(record);
            emittedNatural.insert(record);
        } else if (typeAlign == recordAlign) {
            emittedNatural.insert(record);
        } else {
            customAligned.insert(record);
            if (queued.insert(record).second) {
                if (pending.size() == 65535) { error = "too many nested C layouts"; return; }
                pending.push_back(record);
            }
        }
        wide(layout.getSize().getQuantity());
        number(static_cast<uint32_t>(typeAlign));
        // Clang inserts IndirectFieldDecls immediately after their anonymous
        // container. Keep the promoted leaves in declaration order, with the
        // actual storage path rather than pretending they are extra fields.
        if (!indexed) fieldMacros();
        uint32_t count = 0;
        std::vector<Projection> aliases;
        std::vector<Blocked> blocked;
        llvm::DenseSet<const IdentifierInfo *> resolvedAliases;
        llvm::DenseSet<const IdentifierInfo *> blockedSeen;
        llvm::SmallVector<const IdentifierInfo *, 16> physicalIds;
        for (auto *d : record->decls()) {
            auto *field = llvm::dyn_cast<FieldDecl>(d);
            if ((!field || field->isAnonymousStructOrUnion()) && !llvm::isa<IndirectFieldDecl>(d)) continue;
            if (++count > 65535) { error = "too many C record fields"; return; }
            auto *id = llvm::cast<NamedDecl>(d)->getIdentifier();
            if (!id) continue;
            physicalIds.push_back(id);
            auto found = byFirst.find(id);
            if (found == byFirst.end()) continue;
            for (const Dotted *candidate : found->second) {
                Projection projection{candidate, {}};
                if (resolve(record, projection)) {
                    if (++count > 65535) { error = "too many C record fields"; return; }
                    resolvedAliases.insert(candidate->id);
                    aliases.push_back(std::move(projection));
                } else {
                    if (!error.empty()) return;
                    if (blockedSeen.insert(candidate->id).second)
                        blocked.push_back(diagnoseDotted(q, *candidate));
                }
            }
        }
        auto &pp = ci.getPreprocessor();
        for (const IdentifierInfo *id : physicalIds) {
            if (resolvedAliases.contains(id) || blockedSeen.contains(id)) continue;
            auto *info = pp.getMacroInfo(id);
            if (!info || info->isFunctionLike()) continue;
            if (auto it = dottedByName.find(id); it != dottedByName.end()) {
                blockedSeen.insert(id);
                blocked.push_back(diagnoseDotted(q, *it->second));
            } else {
                std::string text;
                bool isIdentity = false;
                expandMacroText(id, info, text, isIdentity);
                if (!isIdentity) {
                    blockedSeen.insert(id);
                    blocked.push_back({id->getName(), std::move(text), BlockedUnsupported, {}, {}});
                }
            }
        }
        if (blocked.size() > 65535) { error = "too many blocked C record fields"; return; }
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
            if (!field->isBitField())
                align = std::min<unsigned>(align, static_cast<unsigned>(typeAlign));
            while (align > 1 && (offset % (uint64_t(align) * 8))) align >>= 1;
            // Materializing a record by value needs every reachable
            // by-value layout, even if the child tag has no C spelling.
            // getBaseElementType strips arrays but never follows a pointer.
            enqueueRecord(ty);
            if (!error.empty()) return;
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
                origin(alias->loc, TITAN_CLANG_MACRO, alias->name);
                append(reinterpret_cast<const char *>(alias->digest.data()), alias->digest.size());
            }
        };
        for (auto *d : record->decls()) {
            if (auto *promoted = llvm::dyn_cast<IndirectFieldDecl>(d))
                emit(promoted->getAnonField(), promoted->chain(), nullptr);
            else if (auto *field = llvm::dyn_cast<FieldDecl>(d); field && !field->isAnonymousStructOrUnion())
                emit(field, {}, nullptr);
            if (!error.empty()) return;
        }
        llvm::sort(aliases, [](const Projection &a, const Projection &b) { return a.macro->name < b.macro->name; });
        for (const auto &alias : aliases) {
            emit(llvm::cast<FieldDecl>(alias.path.back()), alias.path, alias.macro);
            if (!error.empty()) return;
        }
        llvm::sort(blocked, [](const Blocked &a, const Blocked &b) { return a.name < b.name; });
        number(blocked.size());
        for (const auto &item : blocked) {
            text(item.name);
            text(item.expansion);
            byte(static_cast<uint8_t>(item.kind));
            if (item.kind != BlockedUnsupported) {
                text(item.segment);
                type(item.owner);
                if (!error.empty()) return;
            }
        }
    }

    // Values are encoded as little-endian bits, not decimal strings or host integers.
    void constant(const llvm::APInt &bits) {
        byte(1);
        number((bits.getBitWidth() + 7) / 8);
        for (unsigned offset = 0; offset < bits.getBitWidth(); offset += 8)
            byte(bits.extractBitsAsZExtValue(std::min(8u, bits.getBitWidth() - offset), offset));
    }

    void macroDigest(llvm::ArrayRef<Token> tokens) {
        auto bytes = computeMacroDigest(tokens);
        append(reinterpret_cast<const char *>(bytes.data()), bytes.size());
    }

    QualType mergedType(const ValueDecl *decl) {
        QualType q = decl->getType();
        if (auto *fn = llvm::dyn_cast<FunctionDecl>(decl)) {
            if (fn->getFirstDecl() == fn->getMostRecentDecl()) return q;
            q = fn->getMostRecentDecl()->getType();
            for (const auto *r : fn->redecls()) {
                QualType m = ctx.mergeTypes(q, r->getType());
                if (!m.isNull()) q = m;
            }
        } else if (auto *var = llvm::dyn_cast<VarDecl>(decl)) {
            if (var->getFirstDecl() == var->getMostRecentDecl()) return q;
            q = var->getMostRecentDecl()->getType();
            for (const auto *r : var->redecls()) {
                QualType m = ctx.mergeTypes(q, r->getType());
                if (!m.isNull()) q = m;
            }
        }
        return q;
    }

    const TypedefNameDecl *resolveShadowedTypedef(const TypedefNameDecl *decl) {
        auto &pp = ci.getPreprocessor();
        const IdentifierInfo *cur = decl->getIdentifier();
        if (!cur) return decl;
        llvm::SmallPtrSet<const IdentifierInfo *, 8> seen;
        seen.insert(cur);
        while (auto *info = pp.getMacroInfo(cur)) {
            if (info->isFunctionLike() || info->getNumTokens() != 1) break;
            const Token &tok = info->getReplacementToken(0);
            if (!tok.is(tok::identifier)) break;
            const IdentifierInfo *next = tok.getIdentifierInfo();
            if (!next || !seen.insert(next).second) return decl;
            cur = next;
        }
        if (cur == decl->getIdentifier()) return decl;
        for (auto *d : ctx.getTranslationUnitDecl()->lookup(cur)) {
            if (auto *target = llvm::dyn_cast<TypedefNameDecl>(d)) return target;
        }
        return decl;
    }

    std::string aggregateMemberRejection(QualType q, llvm::DenseSet<const RecordDecl *> &seen) {
        while (auto *at = ctx.getAsArrayType(q)) {
            if (llvm::isa<IncompleteArrayType>(at)) return "flexible array member";
            q = at->getElementType();
        }
        if (q->isPointerType() || q->isFunctionPointerType() || q->isBlockPointerType())
            return "contains a pointer";
        if (auto *rd = q->getAsRecordDecl()) {
            auto *def = rd->getDefinition();
            if (!def) return "incomplete type";
            if (!seen.insert(def).second) return {};
            if (def->hasFlexibleArrayMember()) return "flexible array member";
            for (const auto *field : def->fields()) {
                auto reason = aggregateMemberRejection(field->getType(), seen);
                if (!reason.empty()) return reason;
            }
        }
        return {};
    }

    static bool constantSizeTypeLoc(TypeLoc tl, unsigned depth = 0) {
        if (depth > 64 || tl.isNull()) return false;
        while (true) {
            if (auto p = tl.getAs<ParenTypeLoc>()) { tl = p.getInnerLoc(); continue; }
            if (auto q = tl.getAs<QualifiedTypeLoc>()) { tl = q.getUnqualifiedLoc(); continue; }
            if (auto a = tl.getAs<AttributedTypeLoc>()) { tl = a.getModifiedLoc(); continue; }
            break;
        }
        if (auto arr = tl.getAs<ArrayTypeLoc>()) {
            const Expr *sz = arr.getSizeExpr();
            if (!sz) return false;
            if (auto *ce = llvm::dyn_cast<ConstantExpr>(sz)) sz = ce->getSubExpr();
            if (!llvm::isa<IntegerLiteral>(sz)) return false;
            return constantSizeTypeLoc(arr.getElementLoc(), depth + 1);
        }
        if (auto ptr = tl.getAs<PointerTypeLoc>())
            return constantSizeTypeLoc(ptr.getPointeeLoc(), depth + 1);
        if (auto fn = tl.getAs<FunctionProtoTypeLoc>()) {
            if (!constantSizeTypeLoc(fn.getReturnLoc(), depth + 1)) return false;
            for (const auto *param : fn.getParams()) {
                if (param && param->getTypeSourceInfo() &&
                    !constantSizeTypeLoc(param->getTypeSourceInfo()->getTypeLoc(), depth + 1))
                    return false;
            }
            return true;
        }
        return true;
    }

    std::string aggregateTypeRejection(QualType q) {
        if (q->isArrayType()) return "array compound literal";
        if (!q->isRecordType()) return "scalar compound literal";
        llvm::DenseSet<const RecordDecl *> seen;
        return aggregateMemberRejection(q, seen);
    }

    std::string compoundInitRejection(const Expr *expr, unsigned depth = 0) {
        if (!expr) return "has an unsupported initializer";
        if (depth > 64) return "has an unsupported initializer";
        while (true) {
            if (auto *p = llvm::dyn_cast<ParenExpr>(expr)) { expr = p->getSubExpr(); continue; }
            if (auto *c = llvm::dyn_cast<ConstantExpr>(expr)) { expr = c->getSubExpr(); continue; }
            if (auto *ic = llvm::dyn_cast<ImplicitCastExpr>(expr)) { expr = ic->getSubExpr(); continue; }
            break;
        }
        if (llvm::isa<ImplicitValueInitExpr>(expr) ||
            llvm::isa<IntegerLiteral>(expr) ||
            llvm::isa<FloatingLiteral>(expr) ||
            llvm::isa<CharacterLiteral>(expr) ||
            llvm::isa<CXXBoolLiteralExpr>(expr))
            return {};
        if (llvm::isa<StringLiteral>(expr)) return "contains a string";
        if (llvm::isa<CallExpr>(expr)) return "calls a function";
        if (auto *il = llvm::dyn_cast<InitListExpr>(expr)) {
            if (auto *syn = il->getSyntacticForm()) il = syn;
            for (const Expr *item : il->inits()) {
                auto r = compoundInitRejection(item, depth + 1);
                if (!r.empty()) return r;
            }
            return {};
        }
        if (auto *die = llvm::dyn_cast<DesignatedInitExpr>(expr)) {
            for (unsigned i = 1; i < die->getNumSubExprs(); ++i) {
                auto r = compoundInitRejection(die->getSubExpr(i), depth + 1);
                if (!r.empty()) return r;
            }
            return compoundInitRejection(die->getInit(), depth + 1);
        }
        if (auto *nested = llvm::dyn_cast<CompoundLiteralExpr>(expr))
            return compoundInitRejection(nested->getInitializer(), depth + 1);
        if (auto *cast = llvm::dyn_cast<ExplicitCastExpr>(expr)) {
            if (!cast->getType()->isArithmeticType()) return "casts to a non-arithmetic type";
            return compoundInitRejection(cast->getSubExpr(), depth + 1);
        }
        if (auto *u = llvm::dyn_cast<UnaryExprOrTypeTraitExpr>(expr)) {
            if (u->getKind() != UETT_SizeOf) return "has an unsupported initializer";
            if (!u->isArgumentType()) return "takes the size of an expression";
            if (u->getArgumentType()->isVariablyModifiedType() ||
                !constantSizeTypeLoc(u->getArgumentTypeInfo()->getTypeLoc()))
                return "takes the size of a type whose size is not constant";
            return {};
        }
        if (auto *u = llvm::dyn_cast<UnaryOperator>(expr)) {
            switch (u->getOpcode()) {
            case UO_AddrOf: return "takes an address";
            case UO_Deref: return "reads an object";
            case UO_PreInc: case UO_PostInc: case UO_PreDec: case UO_PostDec:
                return "has a side effect";
            case UO_Plus: case UO_Minus: case UO_Not: case UO_LNot:
                return compoundInitRejection(u->getSubExpr(), depth + 1);
            default: return "has an unsupported initializer";
            }
        }
        if (auto *bo = llvm::dyn_cast<BinaryOperator>(expr)) {
            if (bo->isAssignmentOp()) return "has a side effect";
            if (bo->getOpcode() == BO_Comma) return "uses the comma operator";
            switch (bo->getOpcode()) {
            case BO_Mul: case BO_Div: case BO_Rem: case BO_Add: case BO_Sub:
            case BO_Shl: case BO_Shr: case BO_LT: case BO_GT: case BO_LE:
            case BO_GE: case BO_EQ: case BO_NE: case BO_And: case BO_Xor:
            case BO_Or: case BO_LAnd: case BO_LOr: {
                auto l = compoundInitRejection(bo->getLHS(), depth + 1);
                if (!l.empty()) return l;
                return compoundInitRejection(bo->getRHS(), depth + 1);
            }
            default: return "has an unsupported initializer";
            }
        }
        if (auto *cond = llvm::dyn_cast<ConditionalOperator>(expr)) {
            auto r = compoundInitRejection(cond->getCond(), depth + 1);
            if (!r.empty()) return r;
            r = compoundInitRejection(cond->getTrueExpr(), depth + 1);
            if (!r.empty()) return r;
            return compoundInitRejection(cond->getFalseExpr(), depth + 1);
        }
        if (auto *dr = llvm::dyn_cast<DeclRefExpr>(expr)) {
            if (llvm::isa<EnumConstantDecl>(dr->getDecl())) return {};
            return "names '" + dr->getDecl()->getNameAsString() + "', which is not a C enumerator";
        }
        if (auto *ase = llvm::dyn_cast<ArraySubscriptExpr>(expr)) {
            if (llvm::isa<StringLiteral>(ase->getBase()->IgnoreParenImpCasts()) ||
                llvm::isa<StringLiteral>(ase->getIdx()->IgnoreParenImpCasts()))
                return "contains a string";
            return "reads an object";
        }
        if (llvm::isa<MemberExpr>(expr)) return "reads an object";
        return "has an unsupported initializer";
    }

    static bool isTemporaryCompoundMember(const Expr *expr) {
        bool stepped = false;
        while (expr) {
            expr = expr->IgnoreParenImpCasts();
            if (auto *m = llvm::dyn_cast<MemberExpr>(expr)) { expr = m->getBase(); stepped = true; }
            else if (auto *a = llvm::dyn_cast<ArraySubscriptExpr>(expr)) { expr = a->getBase(); stepped = true; }
            else return stepped && llvm::isa<CompoundLiteralExpr>(expr);
        }
        return false;
    }

    static bool isFloatingConstantBuiltin(unsigned id) {
        switch (id) {
        case Builtin::BI__builtin_inf:
        case Builtin::BI__builtin_inff:
        case Builtin::BI__builtin_infl:
        case Builtin::BI__builtin_huge_val:
        case Builtin::BI__builtin_huge_valf:
        case Builtin::BI__builtin_huge_vall:
        case Builtin::BI__builtin_nan:
        case Builtin::BI__builtin_nanf:
        case Builtin::BI__builtin_nanl:
        case Builtin::BI__builtin_nans:
        case Builtin::BI__builtin_nansf:
        case Builtin::BI__builtin_nansl:
            return true;
        default:
            return false;
        }
    }


    static bool isUnsupportedCallOrAddressMacro(const Expr *expr) {
        expr = expr->IgnoreParens();
        if (auto *u = llvm::dyn_cast<UnaryOperator>(expr)) {
            if (u->getOpcode() == UO_AddrOf) return true;
            if (u->getOpcode() == UO_Deref) {
                const Expr *sub = u->getSubExpr()->IgnoreParens();
                if (auto *call = llvm::dyn_cast<CallExpr>(sub))
                    return call->getNumArgs() > 0 && !isFloatingConstantBuiltin(call->getBuiltinCallee());
                return false;
            }
        }
        if (auto *call = llvm::dyn_cast<CallExpr>(expr))
            return call->getNumArgs() > 0 && !isFloatingConstantBuiltin(call->getBuiltinCallee());
        if (auto *sub = llvm::dyn_cast<ArraySubscriptExpr>(expr)) {
            if (llvm::isa<CallExpr>(sub->getBase()->IgnoreParenImpCasts())) return true;
        }
        return false;
    }

    void macro(const titan_clang_question &question, size_t index) {
        auto *id = &ctx.Idents.get(question.name);
        auto *info = ci.getPreprocessor().getMacroInfo(id);
        if (!info || info->isFunctionLike()) {
            error = std::string("expected an object-like C macro: ") + question.name;
            return;
        }
        if (auto inc = incompleteProbes.find(index); inc != incompleteProbes.end()) {
            auto *alias = findQueryProbe(index);
            const bool probeHasExpr = alias && llvm::isa<TypeOfExprType>(alias->getUnderlyingType().getTypePtr());
            auto clIt = probeCompoundLiterals.find(index);
            const bool isOuterCompound = clIt != probeCompoundLiterals.end() && clIt->second != 0 &&
                                         clIt->second == inc->second.location_raw;
            if (!probeHasExpr && inc->second.count == 1 && inc->second.is_record && isOuterCompound) {
                error = std::string("C macro '") + question.name +
                        "' is a compound literal that Titan does not import: incomplete type";
            } else {
                error = inc->second.diagnostic;
            }
            return;
        }
        if (auto *alias = findQueryProbe(index)) {
            auto *expression = llvm::dyn_cast<TypeOfExprType>(alias->getUnderlyingType().getTypePtr());
            if (!expression) {
                error = std::string("missing macro expression: ") + question.name;
                return;
            }
            auto *value = expression->getUnderlyingExpr()->IgnoreParens();
            QualType q = value->getType();
            if (q->isVoidType()) {
                error = std::string("C macro '") + question.name + "' has void type";
                return;
            }
            if (auto *cl = llvm::dyn_cast<CompoundLiteralExpr>(value)) {
                auto reason = compoundInitRejection(cl->getInitializer());
                if (reason.empty()) reason = aggregateTypeRejection(q);
                if (!reason.empty()) {
                    error = std::string("C macro '") + question.name +
                            "' is a compound literal that Titan does not import: " + reason;
                    return;
                }
                origin(info->getDefinitionLoc(), TITAN_CLANG_MACRO, question.name);
                type(q, 0, nullptr);
                layout(q);
                if (error.empty() && q->isArrayType()) enqueueRecord(q);
                byte(0);
                byte(RValue);
                macroDigest(info->tokens());
                enumOwner(nullptr);
                return;
            }
            if (isTemporaryCompoundMember(value) || isUnsupportedCallOrAddressMacro(value)) {
                error = std::string("member '") + question.name + "' not found inside module 'ffi'";
                return;
            }
            origin(info->getDefinitionLoc(), TITAN_CLANG_MACRO, question.name);
            const auto *ref = llvm::dyn_cast<DeclRefExpr>(value->IgnoreParenImpCasts());
            const auto *fnRef = ref ? llvm::dyn_cast<FunctionDecl>(ref->getDecl()) : nullptr;
            if (fnRef) q = mergedType(fnRef);
            type(q, 0, fnRef);
            layout(q);
            if (error.empty() && q->isArrayType()) enqueueRecord(q);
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
            macroDigest(info->tokens());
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
                const auto *resolved = resolveShadowedTypedef(alias);
                q = ctx.getTypedefType(ElaboratedTypeKeyword::None, {}, resolved);
            } else if (auto *value = llvm::dyn_cast<ValueDecl>(decl)) q = mergedType(value);
            else continue;
            origin(decl->getLocation(), space, question.name);
            type(q, 0, llvm::dyn_cast<FunctionDecl>(decl));
            layout(q);
            if (error.empty() && q->isArrayType()) enqueueRecord(q);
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
    Facts(CompilerInstance &ci, const titan_clang_request &request,
          const std::unordered_map<size_t, titan_bridge::IncompleteProbe> &incompleteProbes,
          const std::unordered_map<size_t, unsigned> &probeCompoundLiterals,
          std::string &data, std::string &error)
        : ci(ci), ctx(ci.getASTContext()), request(request),
          incompleteProbes(incompleteProbes), probeCompoundLiterals(probeCompoundLiterals),
          data(data), error(error) {
        roots.reserve(request.batch->root_count);
        for (size_t i = 0; i < request.batch->root_count; ++i) {
            roots.emplace_back(request.batch->roots[i]);
            llvm::sys::path::remove_dots(roots.back(), true);
        }
        for (size_t i = 0; i + 1 < request.arg_count && searchRootCount < request.batch->root_count; ++i) {
            llvm::StringRef arg(request.args[i]);
            if (arg == "-Xclang") { ++i; continue; }
            if ((arg == "-I" || arg == "-isystem") &&
                llvm::StringRef(request.args[i + 1]) == request.batch->roots[searchRootCount]) {
                ++searchRootCount;
                ++i;
            }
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
            if (emittedTag.contains(record) ||
                (emittedNatural.contains(record) && !customAligned.contains(record))) continue;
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

namespace {
struct ProbeToken {
    tok::TokenKind kind;
    unsigned location_raw;
};

unsigned outerCompoundLiteralLParen(llvm::ArrayRef<ProbeToken> toks) {
    size_t lo = 0, hi = toks.size();
    auto matchingClose = [&](size_t openIdx, tok::TokenKind openKind, tok::TokenKind closeKind) -> size_t {
        unsigned depth = 0;
        for (size_t i = openIdx; i < hi; ++i) {
            if (toks[i].kind == openKind) ++depth;
            else if (toks[i].kind == closeKind) {
                if (--depth == 0) return i;
            }
        }
        return hi;
    };
    while (lo + 1 < hi && toks[lo].kind == tok::l_paren &&
           matchingClose(lo, tok::l_paren, tok::r_paren) == hi - 1) {
        ++lo;
        --hi;
    }
    if (lo >= hi || toks[lo].kind != tok::l_paren) return 0;
    size_t rparen = matchingClose(lo, tok::l_paren, tok::r_paren);
    if (rparen <= lo + 1 || rparen + 1 >= hi) return 0;
    for (size_t i = lo + 1; i < rparen; ++i) {
        if (toks[i].kind == tok::l_brace || toks[i].kind == tok::semi) return 0;
    }
    if (toks[rparen + 1].kind != tok::l_brace) return 0;
    if (matchingClose(rparen + 1, tok::l_brace, tok::r_brace) != hi - 1) return 0;
    for (size_t i = rparen + 1; i + 1 < hi; ++i) {
        if (toks[i].kind == tok::l_paren && toks[i + 1].kind == tok::l_brace) return 0;
    }
    return toks[lo].location_raw;
}
} // namespace

void QueryState::enter(CompilerInstance &ci) {
    auto &pp = ci.getPreprocessor();
    auto &sm = ci.getSourceManager();
    pp.addPPCallbacks(std::make_unique<Includes>(sm, *this));
    enum class State { Outside, SawProbeName, InBody, SawTypedef, SawTypeof, InExpr, AfterExpr };
    struct ProbeWatcher {
        const SourceManager &sm;
        std::unordered_map<size_t, unsigned> &results;
        State state = State::Outside;
        unsigned parenDepth = 0;
        std::vector<ProbeToken> tokens;
        bool overflowed = false;
        ProbeWatcher(const SourceManager &sm, std::unordered_map<size_t, unsigned> &results)
            : sm(sm), results(results) {}

        void operator()(const Token &tok) {
            if (tok.isAnnotation()) return;
            const bool mainFile = sm.isWrittenInMainFile(sm.getExpansionLoc(tok.getLocation()));
            switch (state) {
            case State::Outside:
                if (mainFile && tok.is(tok::identifier) && tok.getIdentifierInfo() &&
                    tok.getIdentifierInfo()->isStr("__titan_query_probe")) {
                    state = State::SawProbeName;
                }
                break;
            case State::SawProbeName:
                if (mainFile && tok.is(tok::l_brace)) state = State::InBody;
                else if (mainFile && tok.is(tok::semi)) state = State::Outside;
                break;
            case State::InBody:
                if (mainFile && tok.is(tok::r_brace)) state = State::Outside;
                else if (mainFile && tok.is(tok::kw_typedef)) state = State::SawTypedef;
                break;
            case State::SawTypedef:
                if (mainFile && (tok.is(tok::kw_typeof) || tok.is(tok::kw_typeof_unqual)))
                    state = State::SawTypeof;
                else state = State::InBody;
                break;
            case State::SawTypeof:
                if (mainFile && tok.is(tok::l_paren)) {
                    state = State::InExpr;
                    parenDepth = 1;
                    tokens.clear();
                    overflowed = false;
                } else {
                    state = State::InBody;
                }
                break;
            case State::InExpr:
                if (tok.is(tok::l_paren)) ++parenDepth;
                else if (tok.is(tok::r_paren) && --parenDepth == 0) {
                    state = State::AfterExpr;
                    break;
                }
                if (!overflowed) {
                    if (tokens.size() < 65536) tokens.push_back({tok.getKind(), tok.getLocation().getRawEncoding()});
                    else overflowed = true;
                }
                break;
            case State::AfterExpr:
                if (mainFile && tok.is(tok::identifier) && tok.getIdentifierInfo()) {
                    llvm::StringRef name = tok.getIdentifierInfo()->getName();
                    size_t idx = 0;
                    if (name.consume_front("__titan_query_") && !name.getAsInteger(10, idx) && idx > 0) {
                        results[idx] = overflowed ? 0u : outerCompoundLiteralLParen(tokens);
                    }
                }
                tokens.clear();
                state = State::InBody;
                break;
            }
        }
    };
    pp.setTokenWatcher(ProbeWatcher(sm, probe_compound_literals));
}

bool QueryState::answer(CompilerInstance &ci, const titan_clang_request &request,
                        titan_clang_result &out, std::string &error) {
    return Facts(ci, request, incomplete_probes, probe_compound_literals, bytes, error).encode(observations, out);
}
