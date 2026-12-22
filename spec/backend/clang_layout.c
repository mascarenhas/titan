/* Compile this client's stdout independently with the destination's Clang.
 * No executable built for the destination is needed for layout extraction. */
#include "clang.h"
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#define COUNT(array) (sizeof(array) / sizeof((array)[0]))

static const char *const types[] = {
    "Packed", "Bits", "Word", "Character", "Pointer",
    "Bool", "SChar", "UChar", "SShort", "UShort", "SInt", "UInt",
    "SLong", "ULong", "SLongLong", "ULongLong",
    "lua_Integer", "lua_Unsigned", "lua_Number", "lu_byte", "ls_byte", "TStatus",
    "Value", "TValue", "StackValue", "StkIdRel", "GCObject", "TString", "UValue",
    "Udata", "Udata0", "Proto", "UpVal", "CClosure", "LClosure", "Closure", "Node",
    "Table", "CallInfo", "lua_State", "global_State", "lua_longjmp", "titan_unwind_floor",
    "titan_adopt_frame", "titan_scope_token", "titan_scope", "TitanModuleData",
    "TitanVargInteger", "TitanVargFloat", "TitanVargBoolean", "TitanVargString",
    "TitanVargArrayOrMap", "TitanVargValue", "TitanVargNominal", "TitanModuleProvider",
    "TitanLinkedModule", "TitanLinkedModules", "TitanStringConst", "TitanTransferEntry",
    "TitanTransferModule", "titan_protobuf_buffer", "TitanCodecPath", "TitanCodecState",
    "TitanTransferCodec", "TitanCodecField", "TitanCodecHandoff"
};

static const char source[] =
    "typedef struct __attribute__((packed)) { char c; long n; } Packed;\n"
    "typedef struct { signed a:3; unsigned b:5; unsigned char bytes[]; } Bits;\n"
    "typedef long Word; typedef char Character; typedef void *Pointer;\n"
    "typedef _Bool Bool; typedef signed char SChar; typedef unsigned char UChar;\n"
    "typedef short SShort; typedef unsigned short UShort;\n"
    "typedef int SInt; typedef unsigned int UInt;\n"
    "typedef long SLong; typedef unsigned long ULong;\n"
    "typedef long long SLongLong; typedef unsigned long long ULongLong;\n"
    "#ifdef WITH_RUNTIME\n#include <titan.h>\n#endif\n";

static int check_error(titan_clang_request request, const char *text, const char *part) {
    request.source = text;
    request.source_length = strlen(text);
    titan_clang_result result;
    int failed = titan_clang_run(&request, &result);
    int ok = failed && result.error && strstr(result.error, part);
    if (!ok) fprintf(stderr, "expected error containing '%s', got %s\n", part,
                     result.error ? result.error : "success");
    titan_clang_dispose(&result);
    return ok;
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    int runtime = !strcmp(argv[3], "runtime");
    titan_clang_request request = {
        .driver = argv[1], .triple = argv[2], .filename = "layout.c",
        .source = source, .source_length = sizeof(source) - 1,
        .args = (const char *const *)(argv + 4), .arg_count = (size_t)argc - 4,
        .types = types, .type_count = runtime ? COUNT(types) : 16,
    };
    if (!check_error(request, "typedef struct Packed Packed;", "complete C object type: Packed") ||
        !check_error(request, "typedef int ; @", "layout.c:1:")) return 1;
    titan_clang_result result;
    if (titan_clang_run(&request, &result)) {
        fprintf(stderr, "%s\n", result.error);
        titan_clang_dispose(&result);
        return 1;
    }
    if (result.type_count != request.type_count || result.types[0].field_count != 2 ||
        result.types[1].field_count != 3 || !result.types[1].fields[0].is_bit_field ||
        !result.types[1].fields[1].is_bit_field || !result.types[1].fields[2].is_flexible) return 1;
    printf("// %s %s %u %u %s\n", result.triple, result.object_format,
           result.pointer_bits, result.long_bits, result.data_layout);
    puts(source);
    printf("_Static_assert(sizeof(void *) * 8 == %u, \"pointer width\");\n", result.pointer_bits);
    printf("_Static_assert(sizeof(long) * 8 == %u, \"long width\");\n", result.long_bits);
    printf("_Static_assert((__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__) == %d, \"endian\");\n",
           result.little_endian);
    puts("#define SIGN(E) _Generic((E), char: ((char)-1 < 0 ? 1 : 2), signed char: 1, "
         "short: 1, int: 1, long: 1, long long: 1, unsigned char: 2, unsigned short: 2, "
         "unsigned int: 2, unsigned long: 2, unsigned long long: 2, _Bool: 2, default: 0)");
    puts("#define RANK(E) _Generic((E), char: 1, signed char: 1, unsigned char: 1, "
         "short: 2, unsigned short: 2, int: 3, unsigned int: 3, long: 4, unsigned long: 4, "
         "long long: 5, unsigned long long: 5, _Bool: 0, float: 1, double: 2, long double: 3, default: 0)");
    for (size_t i = 0; i < result.type_count; i++) {
        const titan_clang_layout *type = &result.types[i];
        const char *n = type->name;
        if (strcmp(n, types[i]) || (i >= 22 && !type->field_count)) return 1;
        printf("_Static_assert(RANK(*(%s *)0) == %u, \"%s rank\");\n", n, type->rank, n);
        printf("_Static_assert(sizeof(%s) * 8 == %" PRIu64 ", \"%s size\");\n", n, type->size_bits, n);
        printf("_Static_assert(_Alignof(%s) * 8 == %u, \"%s align\");\n", n, type->alignment_bits, n);
        printf("_Static_assert(SIGN(*(%s *)0) == %u, \"%s signedness\");\n", n, type->signedness, n);
        for (size_t j = 0; j < type->field_count; j++) {
            const titan_clang_field *field = &type->fields[j];
            const char *f = field->name;
            if (field->is_bit_field) {
                if (strcmp(n, "Bits") || j > 1 || field->offset_bits != (j ? 3 : 0) ||
                    field->width_bits != (j ? 5 : 3) || field->alignment_bits != 0 ||
                    field->signedness != (j ? TITAN_CLANG_UNSIGNED : TITAN_CLANG_SIGNED)) return 1;
                continue; /* C does not permit offsetof or sizeof on a bit-field. */
            }
            printf("_Static_assert(__builtin_offsetof(%s, %s) * 8 == %" PRIu64 ", \"%s.%s offset\");\n",
                   n, f, field->offset_bits, n, f);
            printf("_Static_assert(__alignof__(((%s *)0)->%s) * 8 == %u, \"%s.%s align\");\n",
                   n, f, field->alignment_bits, n, f);
            if (field->is_flexible) {
                if (strcmp(n, "Bits") || strcmp(f, "bytes") || field->width_bits) return 1;
                continue;
            }
            printf("_Static_assert(sizeof(((%s *)0)->%s) * 8 == %" PRIu64 ", \"%s.%s size\");\n",
                   n, f, field->width_bits, n, f);
            printf("_Static_assert(SIGN(((%s *)0)->%s) == %u, \"%s.%s signedness\");\n",
                   n, f, field->signedness, n, f);
        }
    }
    titan_clang_dispose(&result);
    return 0;
}
