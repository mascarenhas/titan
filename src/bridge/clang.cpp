#include "clang.h"
#include "adapter_types.hpp"
#include "query.hpp"
#include <clang/AST/ASTContext.h>
#include <clang/AST/Decl.h>
#include <clang/AST/RecordLayout.h>
#include <clang/AST/Stmt.h>
#include <clang/Basic/CharInfo.h>
#include <clang/Basic/Diagnostic.h>
#include <clang/Basic/FileManager.h>
#include <clang/Basic/SourceManager.h>
#include <clang/Basic/TargetInfo.h>
#include <clang/CodeGen/ModuleBuilder.h>
#include <clang/Frontend/CompilerInstance.h>
#include <clang/Frontend/MultiplexConsumer.h>
#include <clang/Sema/Sema.h>
#include <clang/Tooling/Tooling.h>
#include <llvm/ADT/DenseSet.h>
#include <llvm/IR/Module.h>
#include <llvm/IR/Verifier.h>
#include <llvm/Linker/Linker.h>
#include <llvm/Support/MemoryBuffer.h>
#include <llvm/Support/StringSaver.h>
#include <llvm/Support/VirtualFileSystem.h>
#include <memory>
#include <string>
#include <vector>

using namespace clang;

struct IncompleteError {
    SourceLocation location;
    std::string diagnostic;
    bool is_record = false;
};

struct titan_clang_storage {
    llvm::BumpPtrAllocator arena;
    llvm::StringSaver strings{arena};
    titan_bridge::QueryState queries;
    std::string error;
    llvm::DenseSet<unsigned> duplicate_parameters;
    std::string duplicate_diagnostic;
    std::vector<IncompleteError> incomplete_errors;
    std::string first_non_duplicate_error;
    bool has_hard_error = false;
    bool recovered_prototypes = false;

    template<class T> T *array(size_t count) {
        if (!count) return nullptr;
        T *items = arena.Allocate<T>(count);
        std::uninitialized_value_construct_n(items, count);
        return items;
    }
};

namespace {
class Diagnostics final : public DiagnosticConsumer {
    titan_clang_storage &storage;
    bool allow_recovery;
public:
    Diagnostics(titan_clang_storage &storage, bool allow_recovery)
        : storage(storage), allow_recovery(allow_recovery) {}

    void HandleDiagnostic(DiagnosticsEngine::Level level, const Diagnostic &info) override {
        DiagnosticConsumer::HandleDiagnostic(level, info);
        if (level < DiagnosticsEngine::Error) return;
        const bool duplicate = allow_recovery && info.getID() == diag::err_param_redefinition;
        const bool incomplete = allow_recovery && info.getID() == diag::err_typecheck_decl_incomplete_type;
        if (!allow_recovery) {
            if (!storage.error.empty()) return;
        } else {
            if (duplicate) storage.duplicate_parameters.insert(info.getLocation().getRawEncoding());
            if (duplicate && !storage.duplicate_diagnostic.empty()) return;
            if (!duplicate && !incomplete && storage.has_hard_error) return;
        }
        std::string formatted;
        if (info.hasSourceManager()) {
            auto loc = info.getSourceManager().getPresumedLoc(info.getLocation());
            if (loc.isValid()) {
                formatted = std::string(loc.getFilename()) + ":" + std::to_string(loc.getLine())
                          + ":" + std::to_string(loc.getColumn()) + ": ";
            }
        }
        llvm::SmallString<128> message;
        info.FormatDiagnostic(message);
        formatted.append(message.data(), message.size());
        if (!allow_recovery) {
            storage.error = std::move(formatted);
            return;
        }
        if (duplicate) {
            storage.duplicate_diagnostic = std::move(formatted);
            return;
        }
        if (storage.first_non_duplicate_error.empty()) storage.first_non_duplicate_error = formatted;
        if (incomplete) {
            bool is_record = false;
            if (info.getNumArgs() > 0 && info.getArgKind(0) == DiagnosticsEngine::ak_qualtype) {
                QualType qt = QualType::getFromOpaquePtr(reinterpret_cast<void *>(info.getRawArg(0)));
                is_record = !qt.isNull() && qt->isRecordType();
            }
            storage.incomplete_errors.push_back({info.getLocation(), std::move(formatted), is_record});
        } else {
            storage.has_hard_error = true;
            if (storage.error.empty()) storage.error = storage.first_non_duplicate_error;
        }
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

unsigned conversionRank(ASTContext &ctx, QualType type) {
    if (type->isIntegerType() && !type->isBooleanType()) {
        // Clang's usual arithmetic ordering breaks equal-rank ties in
        // favour of unsigned. Compare within the destination's sign family.
        bool sign = type->isSignedIntegerType();
        if (ctx.getIntegerTypeOrder(type, sign ? ctx.SignedCharTy : ctx.UnsignedCharTy) == 0) return 1;
        if (ctx.getIntegerTypeOrder(type, sign ? ctx.ShortTy : ctx.UnsignedShortTy) == 0) return 2;
        if (ctx.getIntegerTypeOrder(type, sign ? ctx.IntTy : ctx.UnsignedIntTy) == 0) return 3;
        if (ctx.getIntegerTypeOrder(type, sign ? ctx.LongTy : ctx.UnsignedLongTy) == 0) return 4;
        if (ctx.getIntegerTypeOrder(type, sign ? ctx.LongLongTy : ctx.UnsignedLongLongTy) == 0) return 5;
        if (ctx.getIntegerTypeOrder(type, sign ? ctx.Int128Ty : ctx.UnsignedInt128Ty) == 0) return 6;
    } else if (type->isRealFloatingType()) {
        if (ctx.getFloatingTypeOrder(type, ctx.FloatTy) == 0) return 1;
        if (ctx.getFloatingTypeOrder(type, ctx.DoubleTy) == 0) return 2;
        if (ctx.getFloatingTypeOrder(type, ctx.LongDoubleTy) == 0) return 3;
    }
    return 0;
}

void describe(ASTContext &ctx, QualType type, titan_clang_layout &out,
              titan_clang_storage &storage) {
    out.size_bits = ctx.getTypeSize(type);
    out.alignment_bits = ctx.getTypeAlign(type);
    out.signedness = signedness(type);
    out.rank = conversionRank(ctx, type);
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

// The AST is built from already typed operands. Clang performs the ordinary
// argument conversions and owns both sides of the platform calling convention.
class Adapter {
    Sema &sema;
    ASTContext &ctx;
    TranslationUnitDecl *tu;
    SourceLocation loc;
    std::string &error;
    FunctionDecl *copyBuiltin = nullptr;

    Expr *ref(ValueDecl *d) {
        return sema.BuildDeclRefExpr(d, d->getType(), VK_LValue, loc);
    }

    FunctionDecl *function(IdentifierInfo *id, QualType sig) {
        auto *fn = FunctionDecl::Create(ctx, tu, loc, loc, id, sig, nullptr, SC_None);
        llvm::SmallVector<ParmVarDecl *> params;
        for (auto t : sig->castAs<FunctionProtoType>()->getParamTypes()) {
            auto *p = ParmVarDecl::Create(ctx, fn, loc, loc, nullptr, t, nullptr, SC_None, nullptr);
            p->setScopeInfo(0, params.size());
            params.push_back(p);
        }
        fn->setParams(params);
        tu->addDecl(fn);
        return fn;
    }

    VarDecl *temporary(FunctionDecl *fn, QualType result, llvm::SmallVectorImpl<Stmt *> &body) {
        auto *tmp = VarDecl::Create(ctx, fn, loc, loc, nullptr, result, nullptr, SC_None);
        fn->addDecl(tmp);
        body.push_back(new (ctx) DeclStmt(DeclGroupRef(tmp), loc, loc));
        return tmp;
    }

    bool forward(FunctionDecl *bridge, Expr *callee, QualType result) {
        Sema::ContextRAII enter(sema, bridge);
        unsigned index = 0;
        Expr *fn = callee ? callee : ref(bridge->getParamDecl(index++));
        Expr *dest = result->isVoidType() ? nullptr : ref(bridge->getParamDecl(index++));
        llvm::SmallVector<Expr *> args;
        for (; index < bridge->getNumParams(); index++) {
            auto arg = sema.BuildUnaryOp(nullptr, loc, UO_Deref, ref(bridge->getParamDecl(index)));
            if (arg.isInvalid()) return false;
            args.push_back(arg.get());
        }
        auto call = sema.BuildCallExpr(nullptr, fn, loc, args, loc);
        if (call.isInvalid()) return false;
        return returnSnapshot(bridge, result, dest, call.get());
    }

    bool returnSnapshot(FunctionDecl *bridge, QualType result, Expr *dest, Expr *value) {
        llvm::SmallVector<Stmt *> body;
        if (!dest) body.push_back(value);
        else {
            // Initialization, not assignment: a record can contain const
            // members. The result destination is fresh storage, never a home
            // that must be copied back after a mutable pointer argument.
            auto *tmp = temporary(bridge, result, body);
            tmp->setInit(value);
            auto addr = sema.BuildUnaryOp(nullptr, loc, UO_AddrOf, ref(tmp));
            if (addr.isInvalid() || !copyBytes(body, result, dest, addr.get())) return false;
        }
        bridge->setBody(CompoundStmt::Create(ctx, body, {}, loc, loc));
        return true;
    }

    bool copyBytes(llvm::SmallVectorImpl<Stmt *> &body, QualType result, Expr *dest, Expr *address) {
        auto size = ctx.getSizeType();
        llvm::APInt bytes(ctx.getIntWidth(size), ctx.getTypeSizeInChars(result).getQuantity());
        // The parser has already popped its translation-unit scope.
        // Build the builtin declaration directly, without a parser lookup.
        if (!copyBuiltin) {
            constexpr auto id = Builtin::BI__builtin_memcpy;
            ASTContext::GetBuiltinTypeError status;
            auto type = ctx.GetBuiltinType(id, status);
            if (status != ASTContext::GE_None) return false;
            copyBuiltin = sema.CreateBuiltin(&ctx.Idents.get("__builtin_memcpy"), type, id, loc);
        }
        Expr *args[] = {dest, address, IntegerLiteral::Create(ctx, bytes, size, loc)};
        auto copy = sema.BuildCallExpr(nullptr, ref(copyBuiltin), loc, args, loc);
        if (copy.isInvalid()) return false;
        body.push_back(copy.get());
        return true;
    }

    bool reverse(FunctionDecl *entry, FunctionDecl *raw, QualType result) {
        Sema::ContextRAII enter(sema, entry);
        llvm::SmallVector<Stmt *> body;
        llvm::SmallVector<Expr *> args;
        VarDecl *tmp = nullptr;
        if (!result->isVoidType()) {
            tmp = temporary(entry, result, body);
            auto dest = sema.BuildUnaryOp(nullptr, loc, UO_AddrOf, ref(tmp));
            if (dest.isInvalid()) return false;
            args.push_back(dest.get());
        }
        for (auto *p : entry->parameters()) {
            auto addr = sema.BuildUnaryOp(nullptr, loc, UO_AddrOf, ref(p));
            if (addr.isInvalid()) return false;
            args.push_back(addr.get());
        }
        auto call = sema.BuildCallExpr(nullptr, ref(raw), loc, args, loc);
        if (call.isInvalid()) return false;
        body.push_back(call.get());
        if (tmp) {
            auto value = sema.DefaultLvalueConversion(ref(tmp));
            if (value.isInvalid()) return false;
            body.push_back(ReturnStmt::Create(ctx, loc, value.get(), nullptr));
        }
        entry->setBody(CompoundStmt::Create(ctx, body, {}, loc, loc));
        return true;
    }

public:
    Adapter(CompilerInstance &ci, std::string &error)
        : sema(ci.getSema()), ctx(ci.getASTContext()), tu(ctx.getTranslationUnitDecl()),
          loc(ci.getSourceManager().getLocForStartOfFile(ci.getSourceManager().getMainFileID())),
          error(error) {}

    // Taking a raw function's address is a C expression too. Let Clang
    // choose the true function-pointer type, even for a target using sret.
    FunctionDecl *addressGetter(FunctionDecl *entry) {
        auto name = (entry->getName() + "_address").str();
        auto *id = &ctx.Idents.get(name);
        if (!tu->lookup(id).empty()) {
            error = "occupied C entry address getter: " + name;
            return nullptr;
        }
        auto type = ctx.getFunctionType(ctx.getPointerType(entry->getType()), {},
                                        FunctionProtoType::ExtProtoInfo());
        auto *getter = function(id, type);
        Sema::ContextRAII enter(sema, getter);
        auto address = sema.BuildUnaryOp(nullptr, loc, UO_AddrOf, ref(entry));
        if (address.isInvalid()) return nullptr;
        Stmt *body[] = {ReturnStmt::Create(ctx, loc, address.get(), nullptr)};
        getter->setBody(CompoundStmt::Create(ctx, body, {}, loc, loc));
        return getter;
    }

    FunctionDecl *build(const titan_clang_adapter &spec, size_t ordinal) {
        FunctionDecl *callee = nullptr;
        bool inverse = spec.direction == TITAN_CLANG_REVERSE || spec.direction == TITAN_CLANG_PUBLIC_REVERSE;
        QualType signature, witness;
        llvm::SmallVector<QualType> types, extras;
        if (!titan_bridge::AdapterTypes(ctx, spec).decode(witness, extras)) {
            error = "invalid C adapter signature";
            return nullptr;
        }
        Expr *designator = nullptr;
        if (spec.direction >= TITAN_CLANG_DESIGNATOR) {
            auto *probe = &ctx.Idents.get("__titan_operand_" + std::to_string(ordinal));
            for (auto *decl : tu->lookup(probe)) {
                auto *alias = llvm::dyn_cast<TypedefNameDecl>(decl);
                if (!alias) continue;
                auto *type = llvm::dyn_cast<TypeOfExprType>(alias->getUnderlyingType().getTypePtr());
                if (type) designator = type->getUnderlyingExpr()->IgnoreParens();
            }
            if (!designator) { error = "missing C operand expression"; return nullptr; }
            loc = designator->getExprLoc();
            sema.MarkDeclarationsReferencedInExpr(designator);
            if (spec.direction != TITAN_CLANG_DESIGNATOR) {
                auto *id = &ctx.Idents.get(spec.bridge);
                if (!witness.isNull() || extras.size() > 1 || !tu->lookup(id).empty()) {
                    error = "invalid C value adapter";
                    return nullptr;
                }
                auto hasAnonymousTag = [](QualType t) {
                    auto visit = [](auto &&self, QualType q, unsigned depth) -> bool {
                        if (q.isNull() || depth > 48) return false;
                        const Type *raw = q.getTypePtr();
                        if (llvm::isa<TypedefType>(raw)) return false;
                        if (auto *tag = raw->getAsTagDecl()) {
                            if (tag->getName().empty() || !tag->getDeclContext()->isTranslationUnit())
                                return true;
                        }
                        if (auto *ptr = raw->getAs<PointerType>())
                            return self(self, ptr->getPointeeType(), depth + 1);
                        if (auto *arr = llvm::dyn_cast<ArrayType>(raw))
                            return self(self, arr->getElementType(), depth + 1);
                        return false;
                    };
                    return visit(visit, t, 0);
                };
                QualType result;
                bool inferred = extras.empty();
                if (!inferred) {
                    result = extras[0].getUnqualifiedType();
                } else if (spec.direction == TITAN_CLANG_PLACE) {
                    result = ctx.getPointerType(designator->getType());
                    if (!hasAnonymousTag(designator->getType())) {
                        error = "invalid C value adapter";
                        return nullptr;
                    }
                } else {
                    if (!hasAnonymousTag(designator->getType())) {
                        error = "invalid C value adapter";
                        return nullptr;
                    }
                    if (designator->getType()->isArrayType()) {
                        result = designator->getType().getUnqualifiedType();
                    } else {
                        auto promoted = sema.DefaultFunctionArrayLvalueConversion(designator);
                        if (promoted.isInvalid()) return nullptr;
                        designator = promoted.get();
                        result = designator->getType().getUnqualifiedType();
                    }
                }
                if (!result->isObjectType() || result->isIncompleteType()) {
                    error = "invalid C operand storage";
                    return nullptr;
                }
                auto *entry = function(id, ctx.getFunctionType(ctx.VoidTy, {ctx.getPointerType(result)},
                                                               FunctionProtoType::ExtProtoInfo()));
                Sema::ContextRAII enter(sema, entry);
                Expr *dest = ref(entry->getParamDecl(0));
                if (spec.direction == TITAN_CLANG_PLACE) {
                    // Array lvalues (including string literal macros) can
                    // decay or supply a const address, but are never assignable.
                    bool array = designator->isLValue() && designator->getType()->isArrayType();
                    if ((!array && designator->isModifiableLvalue(ctx) != Expr::MLV_Valid) ||
                        designator->refersToBitField()) {
                        error = std::string("expected a writable addressable C lvalue: ") + spec.declaration;
                        return nullptr;
                    }
                    auto address = sema.BuildUnaryOp(nullptr, loc, UO_AddrOf, designator);
                    if (address.isInvalid()) return nullptr;
                    designator = address.get();
                } else if (!inferred && !result->isArrayType()) {
                    auto value = sema.DefaultFunctionArrayLvalueConversion(designator);
                    if (value.isInvalid()) return nullptr;
                    designator = value.get();
                }
                if (!ctx.hasSameUnqualifiedType(result, designator->getType())) {
                    error = "C operand type does not match checked access";
                    return nullptr;
                }
                if (result->isArrayType()) {
                    // An array cannot initialize a temporary of array type.
                    // Copy exactly the verified fixed extent from its lvalue.
                    auto address = sema.BuildUnaryOp(nullptr, loc, UO_AddrOf, designator);
                    if (address.isInvalid()) return nullptr;
                    llvm::SmallVector<Stmt *> body;
                    if (!copyBytes(body, result, dest, address.get())) return nullptr;
                    entry->setBody(CompoundStmt::Create(ctx, body, {}, loc, loc));
                } else if (!returnSnapshot(entry, result, dest, designator)) return nullptr;
                return entry;
            }
        }
        if (spec.direction == TITAN_CLANG_INDIRECT) {
            loc = ctx.getSourceManager().getLocForStartOfFile(ctx.getSourceManager().getMainFileID());
            auto pointer = spec.declaration[0] ? namedType(ctx, spec.declaration)
                         : witness.isNull() ? QualType{} : ctx.getPointerType(witness);
            if (!pointer.isNull() && pointer->isFunctionPointerType()) {
                signature = pointer->getPointeeType();
                types.push_back(pointer);
            }
        } else if (designator) {
            signature = designator->getType();
        } else if (spec.direction == TITAN_CLANG_FORWARD || inverse) {
            if (!spec.declaration[0]) { error = "missing C adapter declaration"; return nullptr; }
            auto *name = &ctx.Idents.get(spec.declaration);
            auto found = tu->lookup(name);
            for (auto *decl : found) {
                if ((callee = llvm::dyn_cast<FunctionDecl>(decl))) break;
            }
            if (inverse && found.empty() && !witness.isNull() && witness->isFunctionProtoType()) {
                loc = ctx.getSourceManager().getLocForStartOfFile(ctx.getSourceManager().getMainFileID());
                callee = function(name, witness);
            }
            if (callee) {
                signature = callee->getType();
                loc = callee->getLocation();
            }
        }
        auto *fn = signature.isNull() ? nullptr : signature->getAs<FunctionType>();
        auto *proto = llvm::dyn_cast_or_null<FunctionProtoType>(fn);
        if (!fn || (inverse && !proto)) {
            error = std::string("expected a C function prototype: ") + spec.declaration;
            return nullptr;
        }
        // A named declaration's noreturn annotation governs control flow,
        // not its argument ABI. Compare only the structural witness but
        // invoke the actual attributed declaration.
        auto abi = signature;
        if (!inverse && fn->getNoReturnAttr())
            abi = QualType(ctx.adjustFunctionType(fn, fn->getExtInfo().withNoReturn(false)), 0);
        if (!witness.isNull() && !ctx.hasSameType(abi, witness)) {
            error = std::string("C prototype does not match checked signature: ") + spec.declaration;
            return nullptr;
        }
        if (inverse && (proto->isVariadic() || callee->isDefined())) {
            error = std::string("expected an undefined nonvariadic C entry: ") + spec.declaration;
            return nullptr;
        }
        if (!extras.empty() && proto && !proto->isVariadic()) {
            error = std::string("extra arguments on a nonvariadic prototype: ") + spec.declaration;
            return nullptr;
        }
        auto *id = &ctx.Idents.get(spec.bridge);
        if (spec.bridge[0] == '\0' || !tu->lookup(id).empty()) {
            error = std::string("invalid or occupied adapter name: ") + spec.bridge;
            return nullptr;
        }
        auto result = fn->getReturnType().getUnqualifiedType();
        if (!result->isVoidType()) {
            if (result->isIncompleteType()) {
                error = std::string("incomplete C result: ") + spec.declaration;
                return nullptr;
            }
            types.push_back(ctx.getPointerType(result));
        }
        auto snapshot = [&](QualType type) {
            if (type.isNull() || type->isIncompleteType() || !type->isObjectType() ||
                type->isArrayType()) {
                error = std::string("expected a complete snapshot type: ") + spec.declaration;
                return false;
            }
            types.push_back(ctx.getPointerType(type.withConst()));
            return true;
        };
        if (proto) for (auto type : proto->getParamTypes()) if (!snapshot(type)) return nullptr;
        for (auto type : extras) if (!snapshot(type)) return nullptr;
        auto *bridge = function(id, ctx.getFunctionType(ctx.VoidTy, types, FunctionProtoType::ExtProtoInfo()));
        bool ok = inverse ? reverse(callee, bridge, result) : forward(bridge, callee ? ref(callee) : designator, result);
        if (!ok) return nullptr;
        return inverse ? callee : bridge;
    }
};

class Consumer final : public ASTConsumer {
    CompilerInstance &ci;
    CodeGenerator *generator;
    const titan_clang_request &request;
    titan_clang_result &out;
public:
    Consumer(CompilerInstance &ci, CodeGenerator *generator, const titan_clang_request &request,
             titan_clang_result &out)
        : ci(ci), generator(generator), request(request), out(out) {}

    void HandleTranslationUnit(ASTContext &ctx) override {
        auto &storage = *out.storage;
        if (ctx.getDiagnostics().hasErrorOccurred()) {
            // Name discovery only: Sema cleared a duplicate prototype label
            // or rejected an incomplete-type macro inside __titan_query_probe.
            // Never recover a broken header declaration, a different error, or
            // an adapter/layout compilation.
            if (!request.batch || request.type_count || request.adapter_count || !storage.error.empty()) return;
            if (storage.duplicate_parameters.empty() && storage.incomplete_errors.empty()) return;
            if (!storage.duplicate_parameters.empty()) {
                auto &pending = storage.duplicate_parameters;
                for (auto *item : ctx.getTranslationUnitDecl()->decls()) {
                    auto *fn = llvm::dyn_cast<FunctionDecl>(item);
                    if (!fn || fn->isThisDeclarationADefinition()) continue;
                    for (auto *param : fn->parameters())
                        if (param->isInvalidDecl()) pending.erase(param->getLocation().getRawEncoding());
                }
                if (!pending.empty()) {
                    storage.error = std::move(storage.duplicate_diagnostic);
                    return;
                }
            }
            if (!storage.incomplete_errors.empty()) {
                const FunctionDecl *probeFn = nullptr;
                for (const auto *d : ctx.getTranslationUnitDecl()->lookup(&ctx.Idents.get("__titan_query_probe"))) {
                    if (const auto *fn = llvm::dyn_cast<FunctionDecl>(d)) { probeFn = fn; break; }
                }
                const auto *body = probeFn ? llvm::dyn_cast_or_null<CompoundStmt>(probeFn->getBody()) : nullptr;
                if (!body) {
                    storage.error = std::move(storage.first_non_duplicate_error);
                    return;
                }
                const auto &sm = ctx.getSourceManager();
                for (const auto &inc : storage.incomplete_errors) {
                    SourceLocation expLoc = sm.getExpansionLoc(inc.location);
                    size_t matched = 0;
                    if (expLoc.isValid()) {
                        for (const Stmt *stmt : body->body()) {
                            const auto *ds = llvm::dyn_cast<DeclStmt>(stmt);
                            if (!ds || !ds->isSingleDecl()) continue;
                            const auto *td = llvm::dyn_cast<TypedefNameDecl>(ds->getSingleDecl());
                            if (!td) continue;
                            llvm::StringRef name = td->getName();
                            size_t idx = 0;
                            if (!name.consume_front("__titan_query_") || name.getAsInteger(10, idx) || idx == 0)
                                continue;
                            SourceLocation begin = sm.getExpansionLoc(ds->getBeginLoc());
                            SourceLocation end = sm.getExpansionLoc(ds->getEndLoc());
                            if (begin.isValid() && end.isValid() &&
                                !sm.isBeforeInTranslationUnit(expLoc, begin) &&
                                !sm.isBeforeInTranslationUnit(end, expLoc)) {
                                matched = idx;
                                break;
                            }
                        }
                    }
                    if (matched == 0) {
                        storage.error = std::move(storage.first_non_duplicate_error);
                        return;
                    }
                    auto &entry = storage.queries.incomplete_probes[matched];
                    if (entry.count == 0) {
                        entry.diagnostic = inc.diagnostic;
                        entry.location_raw = inc.location.getRawEncoding();
                        entry.is_record = inc.is_record;
                    } else {
                        entry.location_raw = 0;
                        entry.is_record = false;
                    }
                    entry.count += 1;
                }
            }
            storage.recovered_prototypes = true;
        }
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
        if (request.batch && !storage.queries.answer(ci, request, out, storage.error)) return;
        if (!request.adapter_count) return;
        Adapter adapter(ci, storage.error);
        for (size_t i = 0; i < request.adapter_count; i++) {
            auto *definition = adapter.build(request.adapters[i], i);
            if (!definition || !generator->HandleTopLevelDecl(DeclGroupRef(definition))) {
                if (storage.error.empty()) storage.error = "failed to generate C adapter";
                return;
            }
            // Header prototypes already have a C-visible designator. Synthetic
            // entries carry the structural witness for their private getter.
            if ((request.adapters[i].direction == TITAN_CLANG_REVERSE ||
                 request.adapters[i].direction == TITAN_CLANG_PUBLIC_REVERSE) && request.adapters[i].signature_length) {
                auto *getter = adapter.addressGetter(definition);
                if (!getter || !generator->HandleTopLevelDecl(DeclGroupRef(getter))) {
                    if (storage.error.empty()) storage.error = "failed to generate C entry address getter";
                    return;
                }
            }
        }
    }
};

class Action final : public ASTFrontendAction {
    const titan_clang_request &request;
    titan_clang_result &out;
    CodeGenerator *generator = nullptr;
public:
    Action(const titan_clang_request &request, titan_clang_result &out)
        : request(request), out(out) {}

    std::unique_ptr<ASTConsumer> CreateASTConsumer(CompilerInstance &ci, llvm::StringRef file) override {
        if (request.batch) out.storage->queries.enter(ci);
        if (!request.adapter_count) return std::make_unique<Consumer>(ci, nullptr, request, out);
        auto &dest = *llvm::unwrap(request.destination);
        auto code = CreateLLVMCodeGen(ci, file, dest.getContext());
        generator = code.get();
        // CodeGen sees original header definitions and all added adapters in
        // one TU, so references to header-local storage share one identity.
        std::vector<std::unique_ptr<ASTConsumer>> consumers;
        consumers.push_back(std::make_unique<Consumer>(ci, generator, request, out));
        consumers.push_back(std::move(code));
        return std::make_unique<MultiplexConsumer>(std::move(consumers));
    }

    void EndSourceFileAction() override {
        auto &error = out.storage->error;
        if (!generator || !error.empty()) return;
        auto module = generator->ReleaseModule();
        auto &dest = *llvm::unwrap(request.destination);
        if (!module) error = "Clang did not produce an adapter module";
        else if (module->getTargetTriple() != dest.getTargetTriple() ||
                 module->getDataLayout() != dest.getDataLayout())
            error = "adapter target does not match the destination module";
        else {
            llvm::raw_string_ostream diagnostics(error);
            if (llvm::verifyModule(*module, &diagnostics)) return;
            if (llvm::Linker::linkModules(dest, std::move(module))) {
                error = "could not link Clang adapters";
                return;
            }
            // Private adapters remain linkable by an independent object in
            // this image; the image's public API is its canonical resolver.
            for (size_t i = 0; i < request.adapter_count; ++i) {
                const auto &spec = request.adapters[i];
                if (spec.direction != TITAN_CLANG_REVERSE && spec.direction != TITAN_CLANG_PUBLIC_REVERSE) {
                    if (auto *fn = dest.getFunction(spec.bridge)) fn->setVisibility(llvm::GlobalValue::HiddenVisibility);
                } else if (spec.signature_length) {
                    if (auto *fn = dest.getFunction(spec.declaration)) {
                        if (spec.direction == TITAN_CLANG_REVERSE) fn->setVisibility(llvm::GlobalValue::HiddenVisibility);
                        else fn->setVisibility(dest.getTargetTriple().isOSBinFormatELF()
                            ? llvm::GlobalValue::ProtectedVisibility : llvm::GlobalValue::DefaultVisibility);
                    }
                    std::string getter = std::string(spec.declaration) + "_address";
                    if (auto *fn = dest.getFunction(getter)) fn->setLinkage(llvm::GlobalValue::InternalLinkage);
                    if (auto *fn = dest.getFunction(spec.bridge); fn && !fn->isDeclaration()) {
                        fn->setVisibility(llvm::GlobalValue::DefaultVisibility);
                        fn->setLinkage(llvm::GlobalValue::InternalLinkage);
                    }
                }
            }
        }
    }
};

bool run(const titan_clang_request &request, titan_clang_result &out) {
    if (request.adapter_count && !request.destination) {
        out.storage->error = "adapters require an LLVM destination";
        return false;
    }
    auto fs = llvm::makeIntrusiveRefCnt<llvm::vfs::OverlayFileSystem>(llvm::vfs::getRealFileSystem());
    auto input = llvm::makeIntrusiveRefCnt<llvm::vfs::InMemoryFileSystem>();
    fs->pushOverlay(input); // Set the overlay's working directory before mapping relative paths.
    auto source = llvm::StringRef(request.source, request.source_length);
    // Place the same unevaluated typed probes used by queries after all
    // authored headers. Their ASTs, never generated C wrapper bodies, are
    // materialized in the functions above. No arbitrary expression text.
    std::string probes;
    for (size_t i = 0; i < request.adapter_count; ++i) {
        const auto &spec = request.adapters[i];
        if (spec.direction < TITAN_CLANG_DESIGNATOR) continue;
        if (!isValidAsciiIdentifier(spec.declaration)) {
            out.storage->error = "invalid C operand name";
            return false;
        }
        if (probes.empty()) probes.assign(source);
        probes += "\ntypedef __typeof__((";
        probes += spec.declaration;
        probes += ")) __titan_operand_" + std::to_string(i) + ";\n";
        if (probes.size() > titan_bridge::QueryState::limit) {
            out.storage->error = "C operand unit exceeds byte limit";
            return false;
        }
    }
    if (!probes.empty()) source = probes;
    input->addFile(request.filename, 0, llvm::MemoryBuffer::getMemBufferCopy(source, request.filename));
    auto observed = request.batch ? out.storage->queries.watch(fs, request) : fs;
    auto files = llvm::makeIntrusiveRefCnt<FileManager>(FileSystemOptions{}, observed);
    std::vector<std::string> args{request.driver, "-fsyntax-only", "-fno-caret-diagnostics",
                                  "-x", "c", "-std=c99", "-target", request.triple};
    for (size_t i = 0; i < request.arg_count; i++) args.emplace_back(request.args[i]);
    args.emplace_back(request.filename);
    const bool allow_recovery = request.batch && !request.type_count && !request.adapter_count;
    Diagnostics diagnostics(*out.storage, allow_recovery);
    tooling::ToolInvocation invocation(std::move(args), std::make_unique<Action>(request, out), files.get());
    invocation.setDiagnosticConsumer(&diagnostics);
    const bool ok = invocation.run();
    auto &storage = *out.storage;
    if (!storage.recovered_prototypes && storage.error.empty()) {
        if (!storage.first_non_duplicate_error.empty()) storage.error = std::move(storage.first_non_duplicate_error);
        else if (!storage.duplicate_diagnostic.empty()) storage.error = std::move(storage.duplicate_diagnostic);
    }
    return (ok || storage.recovered_prototypes) && out.data_layout && storage.error.empty();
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
