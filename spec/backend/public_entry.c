/* Independently compiled C: no Lua entry, hidden state or closure ABI. */
#include "titan.h"
#include <string.h>

extern const TitanRuntimeModule *c_api_runtime(void);
extern void *c_api_symbols(const char *name);
extern int exported(int item) __asm__("c_api_\342\204\263_exported_titan");
typedef int (*Entry)(int);

int check_public_entry(void) {
    const TitanRuntimeModule *module = c_api_runtime();
    if (module->member_count != 1 || strcmp(module->name, "c_api")) return 1;
    const TitanRuntimeMember *raw = module->members;
    if (strcmp(raw->name, "exported") || raw->kind != TITAN_RUNTIME_RAW ||
        raw->slot != TITAN_RUNTIME_NO_SLOT || raw->callable_key || raw->schema) return 2;
    if (raw->native != c_api_symbols("c_api_\342\204\263_exported_titan") ||
        titan_cast_func(Entry, raw->native) != exported) return 3;
    if (exported(-123) != -123 || titan_cast_func(Entry, raw->native)(27) != 27) return 4;
    return 0;
}

#ifndef __wasm__
int main(void) { return check_public_entry(); }
#endif
