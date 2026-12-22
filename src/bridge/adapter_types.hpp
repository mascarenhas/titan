#ifndef TITAN_ADAPTER_TYPES_HPP
#define TITAN_ADAPTER_TYPES_HPP

#include "clang.h"
#include <clang/AST/ASTContext.h>
#include <clang/AST/Decl.h>
#include <llvm/ADT/SmallVector.h>

namespace titan_bridge {

// Bounded structural type witnesses. No C implementation or type spelling is
// parsed here. Resolve aliases and tags *in this translation unit*, preserving
// the canonical declaration and the destination's calling convention.
class AdapterTypes {
    clang::ASTContext &ctx;
    const uint8_t *at;
    size_t left;
    unsigned nodes = 0;
    bool malformed = false;

    uint8_t byte() {
        if (!left) { malformed = true; return 0; }
        --left;
        return *at++;
    }
    uint32_t word() {
        uint32_t n = 0;
        for (unsigned i = 0; i < 4; ++i) n |= static_cast<uint32_t>(byte()) << (8 * i);
        return n;
    }
    bool flag() {
        auto f = byte();
        if (f > 1) malformed = true;
        return f != 0;
    }
    llvm::StringRef name() {
        uint32_t n = word();
        if (!n || n > left || n > 65535) { malformed = true; return {}; }
        llvm::StringRef text(reinterpret_cast<const char *>(at), n);
        at += n;
        left -= n;
        if (text.contains('\0')) malformed = true;
        return text;
    }
    clang::QualType integer() {
        unsigned rank = byte(), bits = word();
        bool sign = flag();
        clang::QualType result;
        switch (rank) {
        case 1: result = sign ? ctx.SignedCharTy : ctx.UnsignedCharTy; break;
        case 2: result = sign ? ctx.ShortTy : ctx.UnsignedShortTy; break;
        case 3: result = sign ? ctx.IntTy : ctx.UnsignedIntTy; break;
        case 4: result = sign ? ctx.LongTy : ctx.UnsignedLongTy; break;
        case 5: result = sign ? ctx.LongLongTy : ctx.UnsignedLongLongTy; break;
        case 6: result = sign ? ctx.Int128Ty : ctx.UnsignedInt128Ty; break;
        default: return {};
        }
        return !result.isNull() && ctx.getTypeSize(result) == bits ? result : clang::QualType{};
    }
    clang::QualType named(bool alias) {
        using namespace clang;
        auto spelling = name();
        unsigned kind = alias ? 0 : byte();
        if (malformed || kind > 2) return {};
        for (auto *decl : ctx.getTranslationUnitDecl()->lookup(&ctx.Idents.get(spelling))) {
            if (alias) {
                if (auto *d = llvm::dyn_cast<TypedefNameDecl>(decl))
                    return ctx.getTypedefType(ElaboratedTypeKeyword::None, {}, d);
            } else if (auto *d = llvm::dyn_cast<TagDecl>(decl)) {
                if ((kind == 0 && d->isStruct()) || (kind == 1 && d->isUnion()) || (kind == 2 && d->isEnum()))
                    return ctx.getCanonicalTagType(d);
            }
        }
        return {};
    }
    clang::QualType type(unsigned depth) {
        using namespace clang;
        if (malformed || depth > 48 || ++nodes > 65535) return {};
        switch (byte()) {
        case 0: return ctx.VoidTy;
        case 1: return ctx.BoolTy;
        case 2: return integer();
        case 3:
            switch (byte()) {
            case 0: return ctx.FloatTy;
            case 1: return ctx.DoubleTy;
            case 2: return ctx.LongDoubleTy;
            default: return {};
            }
        case 4: {
            auto target = type(depth + 1);
            return target.isNull() ? QualType{} : ctx.getPointerType(target);
        }
        case 5: {
            bool immutable = flag(), vol = flag();
            auto base = type(depth + 1);
            if (base.isNull() || base->isFunctionType() || (!immutable && !vol)) return {};
            if (immutable) base = ctx.getConstType(base);
            if (vol) base = ctx.getVolatileType(base);
            return base;
        }
        case 6: {
            uint32_t bound = word();
            auto item = type(depth + 1);
            if (item.isNull() || !item->isObjectType() || item->isIncompleteType() || !bound ||
                ctx.getTypeSizeInChars(item).getQuantity() > INT32_MAX / static_cast<int64_t>(bound)) return {};
            return ctx.getConstantArrayType(item, llvm::APInt(64, bound), nullptr, ArraySizeModifier::Normal, 0);
        }
        case 7: return named(false);
        case 8: return named(true);
        case 9: return prototype(depth + 1);
        case 10: return flag() == ctx.CharTy->isSignedIntegerType() ? QualType(ctx.CharTy) : QualType{};
        default: return {};
        }
    }
    clang::QualType prototype(unsigned depth) {
        using namespace clang;
        if (depth > 48) return {};
        static constexpr CallingConv conventions[] = {
            CC_C, CC_X86StdCall, CC_X86FastCall, CC_X86VectorCall, CC_Win64, CC_X86_64SysV
        };
        const unsigned attributes = byte();
        const unsigned conv = attributes & 7u;
        if (conv >= sizeof(conventions) / sizeof(conventions[0])) return {};
        FunctionProtoType::ExtProtoInfo info;
        info.ExtInfo = info.ExtInfo.withCallingConv(conventions[conv])
            .withNoCallerSavedRegs(attributes & 64u).withCmseNSCall(attributes & 128u);
        const unsigned regparm = (attributes >> 3) & 7u;
        if (regparm) info.ExtInfo = info.ExtInfo.withRegParm(regparm - 1);
        info.Variadic = flag();
        auto result = type(depth + 1);
        if (result.isNull() || result->isArrayType() || result->isFunctionType()) return {};
        uint32_t count = word();
        if (count > 65535 || count > left) return {};
        llvm::SmallVector<QualType> inputs;
        for (uint32_t i = 0; i < count; ++i) {
            auto input = type(depth + 1);
            if (input.isNull() || !input->isObjectType() || input->isArrayType()) return {};
            inputs.push_back(input);
        }
        if (malformed) return {};
        if (!count && info.Variadic) return ctx.getFunctionNoProtoType(result, info.ExtInfo);
        return ctx.getFunctionType(result, inputs, info);
    }
public:
    explicit AdapterTypes(clang::ASTContext &ctx, const titan_clang_adapter &spec)
        : ctx(ctx), at(spec.signature), left(spec.signature_length) {}

    bool decode(clang::QualType &signature, llvm::SmallVectorImpl<clang::QualType> &extras) {
        if (!left) return true; // all types available from a named header declaration
        if (!at || left > 16 * 1024 * 1024) return false;
        if (flag()) {
            signature = prototype(0);
            if (signature.isNull()) return false;
        }
        unsigned n = word();
        if (n > 65535 || n > left) return false;
        for (unsigned i = 0; i < n; ++i) {
            auto extra = type(0);
            if (extra.isNull()) return false;
            extras.push_back(extra);
        }
        return !left && !malformed;
    }
};

} // namespace titan_bridge
#endif
