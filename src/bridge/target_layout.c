/* Host-only Clang client, not a destination executable. Write the bounded
 * layout block of a TPK1 pack in destination-independent byte order. */
#include "clang.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
static const char *const scalars[] = {
    "_Bool", "char", "signed char", "unsigned char", "short", "unsigned short", "int", "unsigned int",
    "long", "unsigned long", "long long", "unsigned long long", "float", "double", "long double",
    "size_t", "ptrdiff_t", "lua_Integer", "lua_Unsigned", "lua_Number", "lu_byte", "ls_byte", "TStatus"
};
static const char *const records[] = {
    "Value", "TValue", "StackValue", "StkIdRel", "GCObject", "TString", "UValue", "Udata", "Udata0",
    "Proto", "UpVal", "CClosure", "LClosure", "Closure", "Node", "Table", "CallInfo", "lua_State",
    "global_State", "lua_longjmp", "titan_unwind_floor", "titan_adopt_frame", "titan_scope_token",
    "titan_scope", "TitanModuleData", "TitanVargInteger", "TitanVargFloat", "TitanVargBoolean",
    "TitanVargString", "TitanVargArrayOrMap", "TitanVargValue", "TitanVargNominal", "TitanModuleProvider",
    "TitanLinkedModule", "TitanLinkedModules", "TitanStringConst", "TitanTransferEntry", "TitanTransferModule",
    "TitanRuntimeType", "TitanRuntimeBinder", "TitanRuntimeField", "TitanRuntimeSchema", "TitanRuntimeMember",
    "TitanRuntimeModule", "TitanRuntimeRequirement", "TitanRuntimeImport",
    "TitanCodecPath", "TitanCodecField"
};

static void word(uint32_t n) {
    for (int i = 0; i < 4; i++) putchar((int)((n >> (8 * i)) & 255));
}

static void text(const char *s) {
    size_t n = strlen(s);
    word((uint32_t)n);
    fwrite(s, 1, n, stdout);
}

static void write_layout(const titan_clang_result *out) {
    text(out->triple);
    text(out->object_format);
    text(out->data_layout);
    putchar(out->pointer_bits);
    putchar(out->long_bits);
    putchar(out->little_endian);
    word(COUNT(scalars));
    for (size_t i = 0; i < COUNT(scalars); i++) {
        const titan_clang_layout *s = &out->types[i];
        text(scalars[i]);
        word((uint32_t)s->size_bits);
        word(s->alignment_bits / 8);
        putchar(s->rank);
        putchar(s->signedness);
    }
    word(COUNT(records));
    for (size_t i = 0; i < COUNT(records); i++) {
        const titan_clang_layout *record = &out->types[COUNT(scalars) + i];
        text(record->name);
        word((uint32_t)(record->size_bits / 8));
        word(record->alignment_bits / 8);
        word((uint32_t)record->field_count);
        for (size_t j = 0; j < record->field_count; j++) {
            const titan_clang_field *field = &record->fields[j];
            text(field->name);
            word((uint32_t)field->offset_bits);
            word(field->is_bit_field ? (uint32_t)field->width_bits : UINT32_MAX);
        }
    }
}

int main(int argc, char **argv) {
    if (argc < 3) return 2;
#ifdef _WIN32
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    char aliases[COUNT(scalars)][32], source[4096] = "#include <titan.h>\n";
    const char *names[COUNT(scalars) + COUNT(records)];
    size_t length = strlen(source);
    for (size_t i = 0; i < COUNT(scalars); i++) {
        snprintf(aliases[i], sizeof(aliases[i]), "titan_scalar_%zu", i);
        names[i] = aliases[i];
        int written = snprintf(source + length, sizeof(source) - length, "typedef %s %s;\n", scalars[i], names[i]);
        if (written < 0 || (size_t)written >= sizeof(source) - length) return 2;
        length += (size_t)written;
    }
    for (size_t i = 0; i < COUNT(records); i++) names[COUNT(scalars) + i] = records[i];
    titan_clang_request request = {
        .driver = argv[1], .triple = argv[2], .filename = "titan_layout.c",
        .source = source, .source_length = length,
        .args = (const char *const *)(argv + 3), .arg_count = (size_t)argc - 3,
        .types = names, .type_count = COUNT(names),
    };
    titan_clang_result result;
    int failed = titan_clang_run(&request, &result);
    if (failed) fprintf(stderr, "%s\n", result.error);
    else write_layout(&result);
    titan_clang_dispose(&result);
    return failed || fflush(stdout) || ferror(stdout);
}
