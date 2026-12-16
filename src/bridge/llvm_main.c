/* One binary job on stdin. Never send Clang or LLVM diagnostics to stdout
 * except as a counted failure reply with the original request identity. */
#include "clang.h"
#include "llvm.h"
#include "llvm_ops.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#define IDENTITY_SIZE 40u  /* TLE + version, request ID, pack key */

static uint32_t little(const uint8_t *p) {
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static int send_bytes(const void *bytes, size_t n) {
    return !n || fwrite(bytes, 1, n, stdout) == n;
}

static int send_word(size_t n) {
    const uint8_t b[] = {(uint8_t)n, (uint8_t)(n >> 8), (uint8_t)(n >> 16), (uint8_t)(n >> 24)};
    return send_bytes(b, 4);
}

static int reply(const uint8_t *id, const titan_llvm_result *result) {
    uint8_t status = result->error != NULL;
    if (result->error_length > TITAN_LLVM_LIMIT || result->object_length > TITAN_LLVM_LIMIT ||
        result->ir_length > TITAN_LLVM_LIMIT) return 0;
    size_t size = IDENTITY_SIZE + 1 + (status ? 4 + result->error_length
                                                : 8 + result->object_length + result->ir_length);
    if (size > TITAN_LLVM_LIMIT || !send_word(size) || !send_bytes(id, IDENTITY_SIZE) || !send_bytes(&status, 1))
        return 0;
    if (status) return send_word(result->error_length) && send_bytes(result->error, result->error_length);
    return send_word(result->object_length) && send_bytes(result->object, result->object_length) &&
           send_word(result->ir_length) && send_bytes(result->ir_text, result->ir_length);
}

/* Consume one counted machine string. Reuse the length field to leave room
 * for its terminator; the following field and input payload stay untouched. */
static const char *text(uint8_t **at, const uint8_t *end) {
    if ((size_t)(end - *at) < 4) return NULL;
    uint32_t n = little(*at);
    *at += 4;
    if (n > (size_t)(end - *at) || memchr(*at, 0, n)) return NULL;
    char *result = (char *)*at - 1;
    if (n) memmove(result, *at, n);
    result[n] = 0;
    *at += n;
    return result;
}

static int clang_unit(titan_clang_request *unit, uint8_t *at, const uint8_t *end) {
    if (end - at > 16 * 1024 * 1024) return 0;
    unit->driver = text(&at, end);
    unit->filename = text(&at, end);
    unit->source = text(&at, end);
    if (!unit->driver || !unit->filename || !unit->source || end - at < 4) return 0;
    unit->source_length = strlen(unit->source);
    unit->arg_count = little(at);
    at += 4;
    if (unit->arg_count > 65535 || unit->arg_count > (size_t)(end - at) / 4) return 0;
    const char **args = unit->arg_count ? calloc(unit->arg_count, sizeof(*args)) : NULL;
    unit->args = args;
    if (unit->arg_count && !args) return 0;
    for (size_t i = 0; i < unit->arg_count; ++i)
        if (!(args[i] = text(&at, end))) return 0;
    if (end - at < 4) return 0;
    unit->adapter_count = little(at);
    at += 4;
    if (!unit->adapter_count || unit->adapter_count > 65535 ||
        unit->adapter_count > (size_t)(end - at) / 13) return 0;
    titan_clang_adapter *adapters = calloc(unit->adapter_count, sizeof(*adapters));
    if (!adapters) return 0;
    unit->adapters = adapters;
    for (size_t i = 0; i < unit->adapter_count; ++i) {
        titan_clang_adapter *item = &adapters[i];
        if (at == end || *at > TITAN_CLANG_PUBLIC_REVERSE) return 0;
        item->direction = (titan_clang_direction)*at++;
        item->declaration = text(&at, end);
        item->bridge = text(&at, end);
        if (!item->declaration || !item->bridge || !*item->bridge || end - at < 4) return 0;
        item->signature_length = little(at);
        at += 4;
        if (!item->signature_length || item->signature_length > (size_t)(end - at)) return 0;
        item->signature = at;
        at += item->signature_length;
    }
    return at == end;
}

static int run(uint8_t *frame, size_t n) {
    if (memcmp(frame, "TLE\2", 4)) return 0;
    uint8_t *at = frame + IDENTITY_SIZE;
    const uint8_t *end = frame + n;
    titan_llvm_target target = {0};
    target.triple = text(&at, end);
    target.cpu = text(&at, end);
    target.features = text(&at, end);
    target.data_layout = text(&at, end);
    if (!target.triple || !target.cpu || !target.features || !target.data_layout || end - at < 6 ||
        at[0] > 1 || at[1] > 1) return 0;
    target.optimized = *at++;
    target.emit_ir = *at++;
    uint32_t length = little(at);
    at += 4;
    if (length > (size_t)(end - at) || end - at - length < 4) return 0;
    const uint8_t *commands = at;
    at += length;
    uint32_t unit_bytes = little(at);
    at += 4;
    if (unit_bytes != (size_t)(end - at)) return 0;
    titan_clang_request unit = {.triple = target.triple};
    int ok = 0;
    if (unit_bytes) {
        if (!clang_unit(&unit, at, end)) goto done;
        target.adapters = &unit;
    }
    titan_llvm_result result;
    titan_llvm_emit(&target, commands, length, &result);
    ok = reply(frame, &result);
    titan_llvm_dispose(&result);
done:
    free((void *)unit.args);
    free((void *)unit.adapters);
    return ok;
}

int main(void) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    uint8_t prefix[4];
    if (fread(prefix, 1, sizeof(prefix), stdin) != sizeof(prefix)) return 2;
    uint32_t size = little(prefix);
    if (size < IDENTITY_SIZE || size > TITAN_LLVM_LIMIT) return 2;
    uint8_t *frame = malloc(size);
    if (!frame) return 2;
    int ok = fread(frame, 1, size, stdin) == size && fgetc(stdin) == EOF && !ferror(stdin) &&
             run(frame, size) && fflush(stdout) == 0;
    free(frame);
    if (!ok) fputs("invalid or incomplete LLVM job\n", stderr);
    return ok ? 0 : 2;
}
