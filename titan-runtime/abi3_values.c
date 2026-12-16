/* Narrow operations over the pinned Lua 5.5.1 macros. Layout, representation
 * selection, conversions and the order of effects are chosen by the emitter. */
#include "abi3_values.h"
#include "lapi.h"
#include "lauxlib.h"
#include "lvm.h"
#include <float.h>
#include <math.h>

void titan_bind_raw_checked(lua_State *L, Udata *owner, const char *name,
    const char *key_name, const TitanStringConst *expected, void **cell) {
    TitanModuleSymbols resolve = ((TitanModuleData *)getudatamem(owner))->symbols;
    const TitanStringConst *key = resolve(key_name);
    void *address = resolve(name);
    if (!address || !key || !titan_runtime_key_equal(key, expected))
        luaL_error(L, "invalid private C binding for '%s'", name);
    void *previous = NULL;
    if (!__atomic_compare_exchange_n(cell, &previous, address, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE) &&
        previous != address)
        luaL_error(L, "foreign function '%s' has a different native binding", name);
}

void *titan_raw_address(void **cell) { return __atomic_load_n(cell, __ATOMIC_ACQUIRE); }

void titan_c_conversion_error(lua_State *L, const char *file, int line, int column, const char *message) {
    luaL_error(L, "%s:%d:%d: %s", file, line, column, message);
}

int titan_c_fits_float(double number) {
    return isfinite(number) && number >= -FLT_MAX && number <= FLT_MAX;
}

int titan_c_fits_int(double number, int bits, int is_signed) {
    double whole = trunc(number);
    double upper = ldexp(1.0, bits - is_signed);
    return isfinite(number) && whole >= (is_signed ? -upper : 0.0) && whole < upper;
}

int titan_c_bool(double number) { return number != 0; }

double titan_c_long_double_cast(const void *input) {
    long double value;
    memcpy(&value, input, sizeof(value));
    return (double)value;
}

void titan_c_integer_to_long_double(void *result, uint64_t input, int is_signed) {
    long double value = is_signed ? (long double)(int64_t)input : (long double)input;
    memcpy(result, &value, sizeof(value));
}

/* The supported targets number bit fields from the low bit of the first
 * byte. Touch only the containing bytes, including for packed final fields. */
uint64_t titan_c_read_bits(const void *source, size_t offset, int width, int is_signed) {
    const unsigned char *bytes = source;
    uint64_t value = 0;
    for (int i = 0; i < width; ++i)
        value |= (uint64_t)((bytes[(offset + i) >> 3] >> ((offset + i) & 7)) & 1u) << i;
    if (is_signed && width < 64 && (value & (UINT64_C(1) << (width - 1))))
        value |= UINT64_MAX << width;
    return value;
}

void titan_c_write_bits(void *destination, size_t offset, int width, uint64_t value) {
    unsigned char *bytes = destination;
    for (int i = 0; i < width; ++i) {
        unsigned char *byte = &bytes[(offset + i) >> 3];
        unsigned bit = (offset + i) & 7;
        *byte = (unsigned char)((*byte & ~(1u << bit)) | (((value >> i) & 1u) << bit));
    }
}

void titan_c_to_long_double(void *result, double number) {
    long double value = number;
    memcpy(result, &value, sizeof(value));
}

double titan_c_from_long_double(lua_State *L, const void *input, const char *file, int line, int column) {
    long double value;
    memcpy(&value, input, sizeof(value));
    if (!isfinite(value) || value < -DBL_MAX || value > DBL_MAX)
        titan_c_conversion_error(L, file, line, column, "type error, numeric value is outside the range of float");
    return (double)value;
}

ptrdiff_t titan_values_open(lua_State *L, int count) {
    if (count < 0 || count > INT_MAX - 4) luaL_error(L, "too many protected values");
    luaL_checkstack(L, count + 4, "reserving Titan roots");
    ptrdiff_t base = savestack(L, L->top.p);
    for (int i = 0; i < count; i++) setnilvalue(s2v(L->top.p + i));
    L->top.p += count;
    return base;
}
void titan_values_close(lua_State *L, ptrdiff_t base) { L->top.p = restorestack(L, base); }
TValue *titan_value_slot(lua_State *L, ptrdiff_t offset) { return s2v(restorestack(L, offset)); }
void *titan_value_payload(Udata *object) { return getudatamem(object); }
void titan_value_copy(lua_State *L, TValue *out, const TValue *input) {
    (void)L;
    setobj(L, out, input);
}
void titan_value_push(lua_State *L, const TValue *input) {
    setobj2s(L, L->top.p, input);
    L->top.p++;
}
/* The caller reserved three distinct slots. Intern before installing a
 * boundary, so even OOM recovery can clear the trace without allocating. */
void titan_recovery_keys(lua_State *L, ptrdiff_t first) {
    TString *key = luaS_newliteral(L, TITAN_BACKTRACE_KEY);
    setsvalue2s(L, restorestack(L, first), key);
    key = luaS_newliteral(L, TITAN_TRACE_PINNED);
    setsvalue2s(L, restorestack(L, first) + 1, key);
    key = luaS_newliteral(L, "");
    setsvalue2s(L, restorestack(L, first) + 2, key);
}

/* Preserve the throw PC in generated code: this helper only sets up Lua's
 * single error operand and optional original trace, never calls lua_error. */
void titan_recovery_raise(lua_State *L, const TValue *error, TString *trace) {
    TValue saved = *error;
    if (trace) {
        lua_pushliteral(L, TITAN_BACKTRACE_KEY);
        setsvalue2s(L, L->top.p, trace);
        L->top.p++;
        lua_rawset(L, LUA_REGISTRYINDEX);
        lua_pushliteral(L, TITAN_TRACE_PINNED);
        lua_pushboolean(L, 1);
        lua_rawset(L, LUA_REGISTRYINDEX);
    }
    titan_value_push(L, &saved);
}

void titan_recovery_report(lua_State *L, int status) {
    titan_unwind_report(L, (TStatus)status);
}

void titan_value_nil(TValue *out) { setnilvalue(out); }
void titan_value_boolean(TValue *out, int value) {
    if (value) setbtvalue(out); else setbfvalue(out);
}
void titan_value_integer(TValue *out, lua_Integer value) { setivalue(out, value); }
void titan_value_float(TValue *out, lua_Number value) { setfltvalue(out, value); }
void titan_value_string(lua_State *L, TValue *out, TString *value) { (void)L; setsvalue(L, out, value); }
void titan_value_map(lua_State *L, TValue *out, Table *value) { (void)L; sethvalue(L, out, value); }
void titan_value_userdata(lua_State *L, TValue *out, Udata *value) { (void)L; setuvalue(L, out, value); }
void titan_value_array(lua_State *L, TValue *out, Table *value) {
    (void)L;
    setuvalue(L, out, titan_array_require_proxy(value));
}
int titan_value_kind(const TValue *value) {
    if (ttisnil(value)) return TITAN_TYPE_NIL;
    if (ttisboolean(value)) return TITAN_TYPE_BOOLEAN;
    if (ttisinteger(value)) return TITAN_TYPE_INTEGER;
    if (ttisfloat(value)) return TITAN_TYPE_FLOAT;
    if (ttisstring(value)) return TITAN_TYPE_STRING;
    if (ttistable(value)) return TITAN_TYPE_MAP;
    if (ttisfulluserdata(value)) return TITAN_TYPE_NOMINAL;
    return 0;
}
int titan_value_truth(const TValue *value) { return !l_isfalse(value); }
void titan_value_barrier(lua_State *L, Udata *object, const TValue *value) {
    luaC_barrierback(L, obj2gco(object), value);
}
void titan_value_failure(lua_State *L, const TValue *value, const char *expected,
                         const char *file, int line, int column) {
    luaL_error(L, "%s:%d:%d: type error, expected %s but found %s", file, line, column,
               expected, titan_found_type_name(L, value));
}
void titan_value_error(lua_State *L, const char *message) { luaL_error(L, "%s", message); }

lua_Integer titan_string_length(TString *value) { return (lua_Integer)tsslen(value); }
TString *titan_integer_text(lua_State *L, lua_Integer value) { return _integer2str(L, value); }
TString *titan_float_text(lua_State *L, lua_Number value) { return _float2str(L, value); }
TString *titan_string_concat(lua_State *L, TString *const *parts, size_t count) {
    size_t total = 0;
    for (size_t i = 0; i < count; i++) {
        size_t length = tsslen(parts[i]);
        if (length >= MAX_SIZE - sizeof(TString) - total) luaL_error(L, "string length overflow");
        total += length;
    }
    char short_bytes[LUAI_MAXSHORTLEN];
    TString *long_string = total > LUAI_MAXSHORTLEN ? luaS_createlngstrobj(L, total) : NULL;
    char *destination = long_string ? getlngstr(long_string) : short_bytes;
    for (size_t i = 0; i < count; i++) {
        size_t length = tsslen(parts[i]);
        memcpy(destination, getstr(parts[i]), length);
        destination += length;
    }
    return long_string ? long_string : luaS_newlstr(L, short_bytes, total);
}

Table *titan_map_new(lua_State *L, ptrdiff_t slot) {
    Table *table = luaH_new(L);
    sethvalue(L, s2v(restorestack(L, slot)), table);
    return table;
}

void titan_map_store(lua_State *L, Table *table, const TValue *key, const TValue *value, int raw) {
    /* The caller reserved three API slots and keeps both snapshots rooted.
     * lua_settable, unlike rawset, performs the VM's one __newindex fallback. */
    sethvalue(L, s2v(L->top.p), table);
    L->top.p++;
    titan_value_push(L, key);
    titan_value_push(L, value);
    if (raw) lua_rawset(L, -3); else lua_settable(L, -3);
    lua_pop(L, 1);
}

/* Each descriptor has a generated, typed accessor. This lookup only finds
 * it and roots the Lua arguments for the duration of the call. */
static int access_member(lua_State *L) {
    int write = lua_gettop(L) == 3;
    size_t length;
    const char *name = luaL_checklstring(L, 2, &length);
    const TitanRuntimeSchema *schema = lua_touserdata(L, lua_upvalueindex(1));
    TValue owner = lua_totvalue(L, lua_upvalueindex(2));
    TValue receiver = lua_totvalue(L, 1);
    if (!ttisfulluserdata(&receiver) || !lua_getmetatable(L, 1) || !lua_rawequal(L, -1, lua_upvalueindex(3)))
        return luaL_error(L, "invalid receiver for '%s'", schema->name);
    lua_pop(L, 1);
    for (size_t i = 0; i < schema->field_count; i++) {
        const TitanRuntimeField *field = &schema->fields[i];
        if (strlen(field->name) != length || memcmp(name, field->name, length)) continue;
        if (write && (field->flags & TITAN_RUNTIME_CONST))
            return luaL_error(L, "cannot assign to const field '%s'", field->name);
        TValue item;
        if (write) item = lua_totvalue(L, 3); else setnilvalue(&item);
        field->access(L, uvalue(&owner), uvalue(&receiver), &item, write);
        if (write) return 0;
        titan_value_push(L, &item);
        return 1;
    }
    return luaL_error(L, "field '%s' does not exist in '%s'", name, schema->name);
}

static int construct_record(lua_State *L) {
    int n = lua_gettop(L);
    lua_pushvalue(L, lua_upvalueindex(1));
    lua_replace(L, 1);
    lua_call(L, n - 1, 1);
    return 1;
}

void titan_value_record(lua_State *L, Udata *module, const TitanRuntimeSchema *schema,
                        int metatable, int statics, int constructor, int visible) {
    luaL_checkstack(L, 8, "installing a Titan record");
    int owner = lua_gettop(L);
    lua_newtable(L);
    int mt = lua_gettop(L);
    lua_pushvalue(L, owner);
    lua_rawsetp(L, mt, TITAN_MT_MOD);
    lua_pushinteger(L, TITAN_RECORD);
    lua_rawsetp(L, mt, TITAN_BRAND);
    lua_pushconstlightuserdata(L, schema);
    lua_rawsetp(L, mt, TITAN_MT_TYPE);
    lua_pushboolean(L, visible);
    lua_rawsetp(L, mt, TITAN_MT_PUBLIC);
    lua_pushlightuserdata(L, titan_cast_func(void *, schema->project));
    lua_rawsetp(L, mt, TITAN_MT_PROJECT);
    if (schema->construct) {
        lua_pushlightuserdata(L, titan_cast_func(void *, schema->construct));
        lua_rawsetp(L, mt, TITAN_MT_CONSTRUCT);
    }
    lua_pushfstring(L, "Titan record %s", schema->name);
    lua_setfield(L, mt, "__metatable");
    lua_pushconstlightuserdata(L, schema);
    lua_pushvalue(L, owner);
    lua_pushvalue(L, mt);
    lua_pushcclosure(L, access_member, 3);
    lua_pushvalue(L, -1);
    lua_setfield(L, mt, "__index");
    lua_setfield(L, mt, "__newindex");
    TValue table = lua_totvalue(L, mt);
    lua_pushstring(L, schema->name);
    lua_rawsetp(L, LUA_REGISTRYINDEX, hvalue(&table));
    lua_newtable(L);
    int methods = lua_gettop(L);
    lua_newtable(L);
    lua_pushliteral(L, "Titan record statics");
    lua_setfield(L, -2, "__metatable");
    lua_pushvalue(L, mt);
    lua_rawsetp(L, -2, TITAN_MT_STATICS);
    if (constructor >= 0) {
        titan_value_push(L, &module->uv[constructor].uv);
        lua_setfield(L, methods, "new");
        titan_value_push(L, &module->uv[constructor].uv);
        lua_pushcclosure(L, construct_record, 1);
        lua_setfield(L, -2, "__call");
    }
    lua_setmetatable(L, methods);
    lua_pushvalue(L, -1);
    lua_rawsetp(L, mt, TITAN_MT_STATICS);
    lua_setiuservalue(L, owner, statics + 1);
    lua_setiuservalue(L, owner, metatable + 1);
}

/* Called only for operations needing the metatable, after the runtime has
 * re-elected and checked the provider. Read-only field access needs no slot. */
void titan_bind_record(lua_State *L, Udata *consumer, int slot, Udata *owner,
                       const TitanRuntimeMember *member) {
    TValue key, result, id;
    if (member->slot >= owner->nuvalue || member->schema == NULL)
        luaL_error(L, "missing record capability for '%s'", member->name);
    const TValue *statics = &owner->uv[member->slot].uv;
    Table *mt = ttistable(statics) ? hvalue(statics)->metatable : NULL;
    setpvalue(&key, TITAN_MT_STATICS);
    if (!mt || tagisempty(luaH_get(mt, &key, &result)) || !ttistable(&result))
        luaL_error(L, "missing record metatable for '%s'", member->name);
    setpvalue(&key, TITAN_MT_TYPE);
    if (tagisempty(luaH_get(hvalue(&result), &key, &id)) ||
        !ttislightuserdata(&id) || pvalue(&id) != member->schema)
        luaL_error(L, "invalid record metatable for '%s'", member->name);
    setobj(L, &consumer->uv[slot].uv, &result);
    luaC_barrierback(L, obj2gco(consumer), &result);
}

void titan_projection_load(lua_State *L, const TValue *source, int arity, int index, TValue *out) {
    Table *items = titan_reflect_projection_input(L, source, (lua_Unsigned)arity);
    if (tagisempty(titan_array_get(items, index, out))) setnilvalue(out);
}

static void trace_table(lua_State *L, const char *key) {
    if (lua_getfield(L, LUA_REGISTRYINDEX, key) != LUA_TTABLE) {
        lua_pop(L, 1);
        lua_newtable(L);
        lua_pushvalue(L, -1);
        lua_setfield(L, LUA_REGISTRYINDEX, key);
    }
}
void titan_trace_function(lua_State *L, const char *symbol, const char *name,
                           lua_CFunction coercive, lua_CFunction strict) {
    luaL_checkstack(L, 3, "registering Titan trace names");
    trace_table(L, TITAN_NAMES_KEY);
    lua_pushstring(L, name);
    lua_setfield(L, -2, symbol);
    lua_pop(L, 1);
#ifdef TITAN_TARGET_BROWSER
    trace_table(L, TITAN_ENTRIES_KEY);
    lua_pushcfunction(L, coercive); lua_pushboolean(L, 1); lua_rawset(L, -3);
    lua_pushcfunction(L, strict); lua_pushboolean(L, 1); lua_rawset(L, -3);
    lua_pop(L, 1);
#else
    (void)coercive;
    (void)strict;
#endif
}
