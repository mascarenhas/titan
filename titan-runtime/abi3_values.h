#ifndef TITAN_ABI3_VALUES_H
#define TITAN_ABI3_VALUES_H
#include "titan.h"
#ifndef TITAN_BUILD_ABI3
#error "ABI 3 value services require the ABI 3 runtime"
#endif

/* All stack coordinates crossing a relocating call are savestack byte offsets.
 * A pointer from titan_value_slot is valid only until the next moving call. */
TITAN_RUNTIME_FUNC ptrdiff_t titan_values_open(lua_State *L, int count);
TITAN_RUNTIME_FUNC void titan_values_close(lua_State *L, ptrdiff_t base);
TITAN_RUNTIME_FUNC void titan_recovery_keys(lua_State *L, ptrdiff_t first);
TITAN_RUNTIME_FUNC void titan_recovery_raise(lua_State *L, const TValue *error, TString *trace);
TITAN_RUNTIME_FUNC void titan_recovery_report(lua_State *L, int status);
TITAN_RUNTIME_FUNC TValue *titan_value_slot(lua_State *L, ptrdiff_t offset);
TITAN_RUNTIME_FUNC void *titan_value_payload(Udata *object);
TITAN_RUNTIME_FUNC void titan_value_copy(lua_State *L, TValue *out, const TValue *input);
TITAN_RUNTIME_FUNC void titan_value_push(lua_State *L, const TValue *input);
TITAN_RUNTIME_FUNC void titan_value_nil(TValue *out);
TITAN_RUNTIME_FUNC void titan_value_boolean(TValue *out, int value);
TITAN_RUNTIME_FUNC void titan_value_integer(TValue *out, lua_Integer value);
TITAN_RUNTIME_FUNC void titan_value_float(TValue *out, lua_Number value);
TITAN_RUNTIME_FUNC void titan_value_string(lua_State *L, TValue *out, TString *value);
TITAN_RUNTIME_FUNC void titan_value_map(lua_State *L, TValue *out, Table *value);
TITAN_RUNTIME_FUNC void titan_value_userdata(lua_State *L, TValue *out, Udata *value);
TITAN_RUNTIME_FUNC void titan_value_array(lua_State *L, TValue *out, Table *value);
TITAN_RUNTIME_FUNC int titan_value_kind(const TValue *value);
TITAN_RUNTIME_FUNC int titan_value_truth(const TValue *value);
TITAN_RUNTIME_FUNC void titan_value_barrier(lua_State *L, Udata *object, const TValue *value);
TITAN_RUNTIME_FUNC void titan_value_failure(lua_State *L, const TValue *value, const char *expected,
    const char *file, int line, int column);
TITAN_RUNTIME_FUNC void titan_value_error(lua_State *L, const char *message);
TITAN_RUNTIME_FUNC void titan_bind_record(lua_State *L, Udata *consumer, int slot, Udata *owner,
    const TitanRuntimeMember *member);
TITAN_RUNTIME_FUNC Table *titan_map_new(lua_State *L, ptrdiff_t slot);
TITAN_RUNTIME_FUNC lua_Integer titan_string_length(TString *value);
TITAN_RUNTIME_FUNC TString *titan_integer_text(lua_State *L, lua_Integer value);
TITAN_RUNTIME_FUNC TString *titan_float_text(lua_State *L, lua_Number value);
TITAN_RUNTIME_FUNC TString *titan_string_concat(lua_State *L, TString *const *parts, size_t count);
TITAN_RUNTIME_FUNC void titan_map_store(lua_State *L, Table *table, const TValue *key,
    const TValue *value, int raw);
TITAN_RUNTIME_FUNC void titan_value_record(lua_State *L, Udata *module, const TitanRuntimeSchema *schema,
    int metatable, int statics, int constructor, int visible);
TITAN_RUNTIME_FUNC void titan_projection_load(lua_State *L, const TValue *source, int arity, int index, TValue *out);
TITAN_RUNTIME_FUNC void titan_trace_function(lua_State *L, const char *symbol, const char *name,
    lua_CFunction coercive, lua_CFunction strict);
#endif
